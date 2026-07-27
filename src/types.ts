export type Env = Cloudflare.Env & {
  PUBLIC_ORIGIN: string;
  ACCESS_TEAM_DOMAIN: string;
  ACCESS_AUD: string;
  VIMEO_TOKEN_ENCRYPTION_KEY: string;
};

export interface ImportWorkflowParams {
  importId: string;
  mode: "scan" | "run";
}

export interface TranscodeWorkflowParams {
  importId?: string;
  videoId: string;
  versionId: string;
}

export interface VideoRow {
  id: string;
  provider: string;
  title: string;
  description: string;
  privacy: string;
  published: number;
  publicly_embeddable: number;
  current_version_id: string | null;
  source_modified_at: string | null;
  provider_metadata: string;
  created_at: string;
  updated_at: string;
}

export interface VersionRow {
  id: string;
  video_id: string;
  status: string;
  source_key: string;
  source_name: string | null;
  source_content_type: string | null;
  source_size: number | null;
  source_kind: string;
  storage_bytes: number | null;
  master_key: string | null;
  poster_key: string | null;
  width: number | null;
  height: number | null;
  duration_seconds: number | null;
  frame_rate: number | null;
  renditions: string;
  caption_tracks: string;
  error: string | null;
  created_at: string;
  completed_at: string | null;
  published_at: string | null;
}

export interface ImportRow {
  id: string;
  app_id: string;
  encrypted_token: string | null;
  token_iv: string | null;
  status: string;
  total_items: number;
  total_bytes: number;
  total_duration_seconds: number;
  projected_stream_bytes: number;
  completed_items: number;
  skipped_items: number;
  failed_items: number;
  error: string | null;
  expires_at: string;
  created_at: string;
  updated_at: string;
}

export interface VimeoVideo {
  uri: string;
  name?: string;
  description?: string;
  width?: number;
  height?: number;
  duration?: number;
  created_time?: string;
  modified_time?: string;
  privacy?: { view?: string; embed?: string };
  embed?: { buttons?: unknown; logos?: unknown; title?: unknown };
  download?: VimeoFile[];
  files?: VimeoFile[];
  pictures?: { sizes?: Array<{ width: number; height: number; link: string }> };
  metadata?: { connections?: { texttracks?: { uri?: string } } };
}

export interface VimeoFile {
  quality?: string;
  type?: string;
  width?: number;
  height?: number;
  size?: number;
  fps?: number;
  link?: string;
  public_name?: string;
}

export interface Rendition {
  name: string;
  width: number;
  height: number;
  fps: number;
  targetBitrate: number;
  maxBitrate: number;
}
