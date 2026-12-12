export interface PlatformInfo {
  readonly isIOS: boolean;
  readonly isAndroid: boolean;
  /** Phone or tablet of any kind. */
  readonly isMobile: boolean;
  /**
   * True when the browser is forced onto WebKit regardless of its branding —
   * every browser on iOS and iPadOS, including Chrome, Edge and Firefox.
   */
  readonly isWebKitOnly: boolean;
  /** Short label for the message, e.g. "Chrome on iOS" or "Android". */
  readonly label: string;
}

interface NavigatorUALite {
  readonly mobile?: boolean;
  readonly platform?: string;
}

/**
 * Platform detection, used as a hard gate before any capability check.
 *
 * Capability detection alone is not enough here, which Phase 1 testing proved:
 * iOS Safari reports support for a MediaRecorder mime type and then produces
 * files we cannot use, and no amount of feature probing distinguishes "can
 * record" from "claims it can record". Phones and tablets are out of scope for
 * a multi-hour 1080p local recording anyway — thermal throttling, aggressive
 * background tab suspension and no disk headroom — so the platform is the
 * right thing to gate on, not the features.
 *
 * Two detection notes:
 *
 * - iPadOS 13+ Safari sends a desktop macOS user agent on purpose. The only
 *   reliable tell is that it reports touch points, which no Mac does.
 * - On iOS every browser is WebKit, so "Chrome" there is Safari's engine with
 *   a different icon. CriOS/FxiOS/EdgiOS are detected for the label only; the
 *   iOS check already blocks them.
 */
export function detectPlatform(): PlatformInfo {
  if (typeof navigator === 'undefined') {
    return {
      isIOS: false,
      isAndroid: false,
      isMobile: false,
      isWebKitOnly: false,
      label: 'Unknown platform',
    };
  }

  const ua = navigator.userAgent;
  const uaData = (navigator as Navigator & { userAgentData?: NavigatorUALite }).userAgentData;
  const maxTouchPoints = navigator.maxTouchPoints ?? 0;

  const isIPhone = /iPhone|iPod/i.test(ua);
  // iPadOS pretending to be macOS: a Mac never reports touch points.
  const isIPad = /iPad/i.test(ua) || (/Macintosh/i.test(ua) && maxTouchPoints > 1);
  const isIOS = isIPhone || isIPad;
  const isAndroid = /Android/i.test(ua);

  // Chromium exposes an authoritative mobile flag; everything else needs the UA.
  const claimsMobile = uaData?.mobile === true;
  const uaMobile = /Mobile|Tablet|Opera Mini|IEMobile|Silk|Kindle|BlackBerry|webOS|Windows Phone/i.test(ua);

  const isMobile = isIOS || isAndroid || claimsMobile || uaMobile;

  const iosBrowser = /CriOS/i.test(ua)
    ? 'Chrome on iOS'
    : /FxiOS/i.test(ua)
      ? 'Firefox on iOS'
      : /EdgiOS/i.test(ua)
        ? 'Edge on iOS'
        : 'Safari on iOS';

  let label: string;
  if (isIPad) label = `${iosBrowser.replace('iOS', 'iPadOS')}`;
  else if (isIOS) label = iosBrowser;
  else if (isAndroid) label = 'Android';
  else if (isMobile) label = 'A mobile browser';
  else label = 'Desktop';

  return { isIOS, isAndroid, isMobile, isWebKitOnly: isIOS, label };
}
