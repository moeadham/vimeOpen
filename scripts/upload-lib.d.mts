export const MAX_UPLOAD_BYTES: number;
export const MAX_DURATION_SECONDS: number;

export function contentTypeFor(filename: string): string;
export function normalizeOrigin(value: string): string;
export function validateUploadRequest(input: { videoId: string; size: number; durationSeconds: number }): void;

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export class VimeOpenClient {
  constructor(options: { origin: string; clientId: string; clientSecret: string; fetch?: FetchLike });
  readonly origin: string;
  request(path: string, options?: { method?: string; json?: unknown; body?: BodyInit }): Promise<any>;
  getVideo(videoId: string): Promise<any>;
  publish(videoId: string): Promise<any>;
}

export interface UploadResult {
  videoId: string;
  versionId: string;
  status: string;
  published: boolean;
  iframeUrl: string;
}

export function uploadVideo(options: {
  client: VimeOpenClient;
  videoId: string;
  filename: string;
  size: number;
  durationSeconds: number;
  readChunk: (offset: number, length: number) => Promise<Uint8Array>;
  contentType?: string;
  title?: string;
  replace?: boolean;
  publish?: boolean;
  wait?: boolean;
  timeoutMs?: number;
  pollIntervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (message: string) => void;
}): Promise<UploadResult>;
