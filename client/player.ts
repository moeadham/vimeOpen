interface PlayerConfig {
  id: string;
  title: string;
  manifest: string;
  poster: string | null;
}

interface HlsInstance {
  loadSource(url: string): void;
  attachMedia(video: HTMLVideoElement): void;
  on(event: string, listener: (event: string, data: HlsEventData) => void): void;
  destroy(): void;
  levels: HlsLevel[];
  startLevel: number;
  autoLevelCapping: number;
  config: { minAutoBitrate: number };
}

interface HlsLevel {
  width: number;
  height: number;
  bitrate: number;
}

interface HlsEventData {
  fatal?: boolean;
  details?: string;
  levels?: HlsLevel[];
}

interface HlsConstructor {
  new (config?: Record<string, unknown>): HlsInstance;
  isSupported(): boolean;
  Events: { ERROR: string; MANIFEST_PARSED: string };
}

export {};

declare global {
  var Hls: HlsConstructor | undefined;
}

const video = document.querySelector<HTMLVideoElement>("#video")!;
const error = document.querySelector<HTMLDivElement>("#error")!;
const params = new URLSearchParams(location.search);
const config: PlayerConfig = {
  id: video.dataset.videoId!,
  title: video.dataset.title!,
  manifest: video.dataset.manifest!,
  poster: video.dataset.poster || null,
};

function boolParam(name: string, fallback: boolean): boolean {
  const value = params.get(name);
  if (value === null) return fallback;
  return !["0", "false", "no", "off"].includes(value.toLowerCase());
}

function qualityHeight(value: string | null): number | null {
  if (!value || value.toLowerCase() === "auto") return null;
  const normalized = value.toLowerCase();
  if (normalized === "2k") return 1440;
  if (normalized === "4k") return 2160;
  const match = /^(\d+)p$/.exec(normalized);
  return match ? Number(match[1]) : null;
}

function renditionHeight(level: HlsLevel): number {
  return Math.min(level.width, level.height);
}

function findQualityLevel(levels: HlsLevel[], requestedHeight: number | null): number {
  if (requestedHeight === null) return -1;
  return levels.findIndex((level) => renditionHeight(level) === requestedHeight);
}

function timecodeSeconds(value: string | null): number {
  if (!value) return 0;
  if (/^\d+(?:\.\d+)?$/.test(value)) return Number(value);
  const match = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?$/i.exec(value);
  if (!match) return 0;
  return Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0);
}

const background = boolParam("background", false);
video.autoplay = boolParam("autoplay", background);
video.muted = boolParam("muted", background || video.autoplay);
video.defaultMuted = video.muted;
video.loop = boolParam("loop", background);
video.controls = boolParam("controls", !background);
video.playsInline = boolParam("playsinline", true);
video.style.objectFit = params.get("fit") === "cover" ? "cover" : "contain";
video.poster = params.get("poster") || config.poster || "";
video.setAttribute("aria-label", config.title || `Video ${config.id}`);
video.tabIndex = 0;

const transparent = boolParam("transparent", true);
if (!transparent) {
  document.documentElement.style.background = "#000";
  document.body.style.background = "#000";
  document.querySelector<HTMLElement>("#frame")!.style.background = "#000";
  video.style.background = "#000";
}

const preload = params.get("preload");
if (preload === "none" || preload === "metadata" || preload === "auto") {
  video.preload = preload;
} else if (preload === "metadata_on_hover" || preload === "auto_on_hover") {
  video.preload = "none";
  const hoverPreload = preload === "auto_on_hover" ? "auto" : "metadata";
  const enablePreload = () => {
    video.preload = hoverPreload;
  };
  video.addEventListener("pointerenter", enablePreload, { once: true });
  video.addEventListener("focus", enablePreload, { once: true });
}

const pictureInPicture = boolParam("pip", true);
video.disablePictureInPicture = !pictureInPicture;
const fullscreen = boolParam("fullscreen", true);
if (!fullscreen) video.setAttribute("controlslist", "nofullscreen");

const airplay = boolParam("airplay", true);
const chromecast = boolParam("chromecast", true);
video.setAttribute("x-webkit-airplay", airplay ? "allow" : "deny");
video.disableRemotePlayback = !chromecast;

const fragmentTime = new URLSearchParams(location.hash.slice(1)).get("t");
const startTime = timecodeSeconds(params.get("startTime") ?? params.get("t") ?? fragmentTime);
let startApplied = false;
video.addEventListener("loadedmetadata", () => {
  if (!startApplied && Number.isFinite(startTime) && startTime > 0 && startTime < video.duration) {
    video.currentTime = startTime;
    startApplied = true;
  }
});

const captionsEnabled = boolParam("cc", true);
const defaultTextTrack = params.get("texttrack") ?? params.get("defaultTextTrack");
function applyTextTrackPreference(): void {
  const requestedLanguage = defaultTextTrack?.split(".")[0]?.toLowerCase();
  for (const track of Array.from(video.textTracks)) {
    const matches = Boolean(requestedLanguage)
      && (track.language.toLowerCase() === requestedLanguage
        || track.language.toLowerCase().split("-")[0] === requestedLanguage?.split("-")[0]
        || track.label.toLowerCase() === requestedLanguage);
    if (!captionsEnabled) track.mode = "disabled";
    else if (defaultTextTrack) track.mode = matches ? "showing" : "disabled";
  }
}
video.addEventListener("loadedmetadata", applyTextTrackPreference);
video.textTracks.addEventListener("addtrack", applyTextTrackPreference);

const keyboard = boolParam("keyboard", true);
if (keyboard) {
  addEventListener("keydown", (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const key = event.key.toLowerCase();
    if (key === " " || key === "k") {
      event.preventDefault();
      if (video.paused) void video.play().catch(() => undefined);
      else video.pause();
    } else if (key === "arrowleft") {
      event.preventDefault();
      video.currentTime = Math.max(0, video.currentTime - 5);
    } else if (key === "arrowright") {
      event.preventDefault();
      video.currentTime = Math.min(video.duration || Infinity, video.currentTime + 5);
    } else if (key === "m") {
      event.preventDefault();
      video.muted = !video.muted;
    } else if (key === "f" && fullscreen) {
      event.preventDefault();
      if (document.fullscreenElement) void document.exitFullscreen();
      else void video.requestFullscreen();
    } else if (key === "p" && pictureInPicture && document.pictureInPictureEnabled) {
      event.preventDefault();
      if (document.pictureInPictureElement) void document.exitPictureInPicture();
      else void video.requestPictureInPicture();
    }
  });
}

const autopause = boolParam("autopause", true);
const playerInstanceId = crypto.randomUUID();
const autopauseChannel = autopause && "BroadcastChannel" in globalThis
  ? new BroadcastChannel("vimeopen-autopause")
  : null;
autopauseChannel?.addEventListener("message", (event: MessageEvent<string>) => {
  if (event.data !== playerInstanceId) video.pause();
});
video.addEventListener("play", () => autopauseChannel?.postMessage(playerInstanceId));
addEventListener("pagehide", () => autopauseChannel?.close(), { once: true });

function showError(message: string): void {
  error.textContent = message;
  error.style.display = "grid";
}

function startPlayback(): void {
  if (video.autoplay) {
    void video.play().catch(() => {
      if (!video.muted) {
        video.muted = true;
        video.defaultMuted = true;
        void video.play().catch(() => undefined);
      }
    });
  }
}

const userAgent = navigator.userAgent;
const isIos = /iPad|iPhone|iPod/.test(userAgent)
  || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const isDesktopSafari = navigator.vendor === "Apple Computer, Inc."
  && /Safari/.test(userAgent)
  && !/Chrome|Chromium|CriOS|FxiOS|EdgiOS|Edg\//.test(userAgent);
const useNativeHls = Boolean(video.canPlayType("application/vnd.apple.mpegurl")) && (isIos || isDesktopSafari);

if (useNativeHls) {
  video.src = config.manifest;
  video.addEventListener("loadedmetadata", startPlayback, { once: true });
} else if (globalThis.Hls?.isSupported()) {
  const hls = new globalThis.Hls({
    capLevelToPlayerSize: true,
    startLevel: -1,
    abrEwmaDefaultEstimate: 1_000_000,
    maxBufferLength: 30,
    backBufferLength: 30,
    enableWorker: true,
  });
  hls.loadSource(config.manifest);
  hls.attachMedia(video);
  hls.on(globalThis.Hls.Events.MANIFEST_PARSED, (_event: string, data: HlsEventData) => {
    const levels = data.levels ?? hls.levels;
    const initialLevel = findQualityLevel(
      levels,
      qualityHeight(params.get("initial_quality") ?? params.get("quality")),
    );
    const maxLevel = findQualityLevel(levels, qualityHeight(params.get("max_quality")));
    const minLevel = findQualityLevel(levels, qualityHeight(params.get("min_quality")));
    if (maxLevel >= 0) hls.autoLevelCapping = maxLevel;
    if (minLevel >= 0) {
      const boundedMinLevel = maxLevel >= 0 ? Math.min(minLevel, maxLevel) : minLevel;
      hls.config.minAutoBitrate = levels[boundedMinLevel]?.bitrate ?? 0;
    }
    if (initialLevel >= 0) {
      hls.startLevel = maxLevel >= 0 ? Math.min(initialLevel, maxLevel) : initialLevel;
    }
  });
  hls.on(globalThis.Hls.Events.ERROR, (_event: string, data: HlsEventData) => {
    if (data.fatal) showError(`Playback failed: ${data.details ?? "unknown streaming error"}`);
  });
  video.addEventListener("loadedmetadata", startPlayback, { once: true });
  addEventListener("pagehide", () => hls.destroy(), { once: true });
} else {
  showError("This browser cannot play adaptive HLS video.");
}
