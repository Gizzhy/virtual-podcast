import { selectRecordingMime } from './mime';
import { detectPlatform, type PlatformInfo } from './platform';

export type GateVerdict = 'supported' | 'warn' | 'blocked';

/**
 * Why the gate blocked, which decides what the user is told.
 *
 * - platform: a phone or tablet. Nothing to fix in the browser.
 * - engine:   a non-Chromium engine on the desktop (Safari, Firefox, anything
 *             WebKit-backed). Fixable by switching browser.
 * - capability: Chromium-ish, but something we need is genuinely missing.
 */
export type BlockReason = 'platform' | 'engine' | 'capability';

export interface BrandInfo {
  /** Best-effort human label, e.g. "Chrome 141" or "Safari". */
  readonly label: string;
  readonly isChrome: boolean;
  readonly isChromium: boolean;
  readonly isSafari: boolean;
  readonly isFirefox: boolean;
}

export interface CapabilityReport {
  readonly verdict: GateVerdict;
  readonly brand: BrandInfo;
  readonly platform: PlatformInfo;
  readonly blockReason: BlockReason | null;
  /** Headline for the block page. */
  readonly headline: string;
  /** One-sentence explanation shown under the headline. */
  readonly explanation: string;
  /** Human-readable reasons a capability check failed. Empty when supported. */
  readonly missing: readonly string[];
  /** Non-fatal notes, e.g. "untested Chromium browser". */
  readonly warnings: readonly string[];
  readonly recordingMimeType: string | null;
}

interface UserAgentBrand {
  readonly brand: string;
  readonly version: string;
}

interface NavigatorUAData {
  readonly brands?: readonly UserAgentBrand[];
}

function detectBrand(): BrandInfo {
  const nav = navigator as Navigator & { userAgentData?: NavigatorUAData };
  const ua = navigator.userAgent;

  // Firefox and Safari never contain a Chromium brand entry, and Safari's UA is
  // the one that lies the most, so check the exclusions first.
  const isFirefox = /firefox|fxios/i.test(ua);
  const isSafari = !isFirefox && /safari/i.test(ua) && !/chrome|chromium|crios|edg|opr/i.test(ua);

  const brands = nav.userAgentData?.brands ?? [];
  // Chrome itself reports both "Google Chrome" and "Chromium" in brands; Edge,
  // Brave, Arc and Opera report "Chromium" plus their own (or, in Brave's case,
  // only Chromium). UA string sniffing cannot tell them apart, because Edge's
  // UA contains the literal "Chrome".
  const hasChromiumBrand = brands.some((b) => /chromium/i.test(b.brand));
  const googleChromeBrand = brands.find((b) => /google chrome/i.test(b.brand));
  const otherChromiumBrand = brands.find(
    (b) => !/chromium|not.a.brand|google chrome/i.test(b.brand),
  );

  const isChromium = hasChromiumBrand || (!isFirefox && !isSafari && /chrome|chromium/i.test(ua));
  // Treat Chrome as "Google Chrome brand present and no other vendor brand".
  const isChrome = Boolean(googleChromeBrand) && !otherChromiumBrand;

  let label: string;
  if (isFirefox) label = 'Firefox';
  else if (isSafari) label = 'Safari';
  else if (googleChromeBrand && !otherChromiumBrand) {
    label = `Chrome ${googleChromeBrand.version}`;
  } else if (otherChromiumBrand) {
    label = `${otherChromiumBrand.brand} ${otherChromiumBrand.version}`.trim();
  } else if (isChromium) label = 'Chromium';
  else label = 'Unknown browser';

  return { label, isChrome, isChromium, isSafari, isFirefox };
}

/**
 * Capability-first browser gate.
 *
 * We do not block on the browser name, because Edge, Brave, Arc and plain
 * Chromium pass every check this app needs, while a UA containing "Chrome"
 * proves nothing. We block when a capability is genuinely absent (which is
 * what rules Safari and Firefox out: neither can record the codecs we need
 * into a container we can stitch), and warn on Chromium browsers we have not
 * tested.
 */
export function checkCapabilities(): CapabilityReport {
  const brand = detectBrand();
  const platform = detectPlatform();
  const missing: string[] = [];
  const warnings: string[] = [];

  if (typeof window === 'undefined') {
    return {
      verdict: 'blocked',
      brand,
      platform,
      blockReason: 'capability',
      headline: 'Please use Google Chrome',
      explanation: 'This page could not inspect your browser.',
      missing: ['No window object'],
      warnings: [],
      recordingMimeType: null,
    };
  }

  // Hard platform gate, ahead of every capability check.
  //
  // Phones and tablets passed the capability checks in Phase 1 testing — iOS
  // Safari answers isTypeSupported() affirmatively for a format it cannot
  // usefully produce — and then cannot do the job regardless: an hour of
  // 1080p30 local recording needs a machine that will not thermally throttle,
  // will not suspend the tab in the background, and has gigabytes of free
  // disk. No feature probe expresses that, so we gate on the platform.
  if (platform.isMobile) {
    return {
      verdict: 'blocked',
      brand,
      platform,
      blockReason: 'platform',
      headline: 'Please join from a laptop or desktop using Chrome',
      explanation:
        `${platform.label} cannot record the high-quality local track this studio needs. ` +
        'Phones and tablets throttle under load, suspend background tabs and cannot be trusted ' +
        'with an hour of 1080p recording.',
      missing: [],
      warnings: [],
      recordingMimeType: null,
    };
  }

  // Engine gate. Desktop Safari and Firefox are blocked by name rather than by
  // consequence, because isTypeSupported() is not trustworthy enough to be the
  // only thing standing between a guest and an unusable recording.
  if (brand.isSafari || brand.isFirefox) {
    return {
      verdict: 'blocked',
      brand,
      platform,
      blockReason: 'engine',
      headline: 'Please use Google Chrome',
      explanation:
        `${brand.label} cannot record the formats this studio produces. Chrome on macOS or ` +
        'Windows is the tested setup; Edge, Brave and Arc also work.',
      missing: [],
      warnings: [],
      recordingMimeType: null,
    };
  }

  if (!window.isSecureContext) {
    missing.push('A secure context (https, or localhost) is required for camera access');
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    missing.push('navigator.mediaDevices.getUserMedia is unavailable');
  }
  if (!navigator.mediaDevices?.enumerateDevices) {
    missing.push('Device enumeration is unavailable, so device pickers cannot work');
  }
  if (typeof MediaRecorder === 'undefined') {
    missing.push('MediaRecorder is unavailable, so local recording is impossible');
  }
  if (typeof indexedDB === 'undefined') {
    missing.push('IndexedDB is unavailable, so crash-safe chunk storage is impossible');
  }
  if (typeof RTCPeerConnection === 'undefined') {
    missing.push('WebRTC is unavailable, so the live call cannot run');
  }
  if (typeof RTCRtpSender === 'undefined' || !('getCapabilities' in RTCRtpSender)) {
    missing.push('RTCRtpSender.getCapabilities is unavailable (needed for simulcast)');
  }
  if (typeof AudioContext === 'undefined') {
    missing.push('Web Audio is unavailable, so the mic meter and sync beep cannot work');
  }

  const mime = selectRecordingMime();
  if (typeof MediaRecorder !== 'undefined' && !mime) {
    missing.push('None of this app’s recording formats are supported by your browser');
  }

  if (missing.length === 0) {
    if (!brand.isChrome) {
      warnings.push(
        `${brand.label} is Chromium-based and passes every capability check, but this app is only tested on Chrome. Recording quality is at your own risk.`,
      );
    }
    if (!('requestVideoFrameCallback' in HTMLVideoElement.prototype)) {
      warnings.push(
        'requestVideoFrameCallback is unavailable, so recording start times will be slightly less precise.',
      );
    }
  }

  const verdict: GateVerdict =
    missing.length > 0 ? 'blocked' : warnings.length > 0 ? 'warn' : 'supported';

  return {
    verdict,
    brand,
    platform,
    blockReason: missing.length > 0 ? 'capability' : null,
    headline: 'Please use Google Chrome',
    explanation:
      'Studio records every participant locally in full quality, which needs browser features ' +
      `${brand.label} does not provide.`,
    missing,
    warnings,
    recordingMimeType: mime?.mimeType ?? null,
  };
}
