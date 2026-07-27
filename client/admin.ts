const api = "/admin/api";
const content = document.querySelector<HTMLElement>("#content")!;
const statusToast = document.querySelector<HTMLElement>("#status")!;
let videoQuery = "";
let videoStatus = "";
export {};

interface ImportRecord {
  id: string;
  status: string;
  total_items: number;
  total_bytes: number;
  total_duration_seconds: number;
  projected_stream_bytes: number;
  completed_items: number;
  skipped_items: number;
  failed_items: number;
  error?: string | null;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${api}${path}`, init);
  const body = await response.json() as T & { error?: string };
  if (!response.ok) throw new Error(body.error ?? `Request failed (${response.status})`);
  return body;
}

function bytes(value: number): string {
  return new Intl.NumberFormat(undefined, { style: "unit", unit: "megabyte", maximumFractionDigits: 1 })
    .format(value / 1_000_000);
}

function duration(seconds: number): string {
  return `${Math.floor(seconds / 60).toLocaleString()} min`;
}

function esc(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);
}

async function loadVideos(): Promise<void> {
  const search = new URLSearchParams();
  if (videoQuery) search.set("q", videoQuery);
  if (videoStatus) search.set("status", videoStatus);
  const data = await request<{ videos: Array<Record<string, unknown>> }>(`/videos${search.size ? `?${search}` : ""}`);
  content.innerHTML = `<section class="panel"><div class="panel-head"><h2>Videos</h2><button id="refresh">Refresh</button></div>
    <form id="video-filter" class="actions"><label>Search ID or title<input name="q" value="${esc(videoQuery)}"></label>
    <label>Status<select name="status"><option value="">All</option>
      ${["published", "unpublished", "ready", "failed", "queued", "processing"].map((value) =>
        `<option value="${value}"${videoStatus === value ? " selected" : ""}>${value}</option>`).join("")}
    </select></label><button type="submit">Filter</button><button type="button" id="clear-filter">Clear</button></form>
    <div class="table-wrap"><table><thead><tr><th>ID</th><th>Title</th><th>Provider</th><th>Privacy</th><th>Status</th><th>Storage</th><th>Actions</th></tr></thead>
    <tbody>${data.videos.map((video) => `<tr>
      <td><code>${esc(video.id)}</code></td><td>${esc(video.title)}</td><td>${esc(video.provider)}</td>
      <td>${esc(video.privacy)}</td><td><span class="pill">${video.published ? "published" : "unpublished"} / ${esc(video.version_status ?? "no version")}</span></td>
      <td>${video.storage_bytes ? bytes(Number(video.storage_bytes)) : video.source_size ? `${bytes(Number(video.source_size))} source` : "—"}</td>
      <td class="actions"><button data-copy="${esc(video.id)}">Copy URL</button><button data-manage="${esc(video.id)}">Manage</button><button data-toggle="${esc(video.id)}" data-published="${video.published ? 1 : 0}">${video.published ? "Unpublish" : "Publish"}</button></td>
    </tr>`).join("") || `<tr><td colspan="7">No videos yet.</td></tr>`}</tbody></table></div></section>`;
  document.querySelector("#refresh")?.addEventListener("click", () => void loadVideos());
  document.querySelector<HTMLFormElement>("#video-filter")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget as HTMLFormElement);
    videoQuery = String(form.get("q") ?? "").trim();
    videoStatus = String(form.get("status") ?? "");
    void loadVideos();
  });
  document.querySelector("#clear-filter")?.addEventListener("click", () => {
    videoQuery = "";
    videoStatus = "";
    void loadVideos();
  });
  document.querySelectorAll<HTMLButtonElement>("[data-copy]").forEach((button) => button.addEventListener("click", () => {
    void navigator.clipboard.writeText(`${location.origin}/video/${button.dataset.copy}`);
    flash("Iframe URL copied");
  }));
  document.querySelectorAll<HTMLButtonElement>("[data-toggle]").forEach((button) => button.addEventListener("click", async () => {
    await request(`/videos/${button.dataset.toggle}/${button.dataset.published === "1" ? "unpublish" : "publish"}`, { method: "POST" });
    await loadVideos();
  }));
  document.querySelectorAll<HTMLButtonElement>("[data-manage]").forEach((button) => button.addEventListener("click", () => void loadVideo(button.dataset.manage!)));
}

async function loadVideo(id: string): Promise<void> {
  const data = await request<{
    video: Record<string, unknown>;
    versions: Array<Record<string, unknown>>;
    iframeUrl: string;
  }>(`/videos/${id}`);
  content.innerHTML = `<section class="panel"><div class="panel-head"><h2>${esc(data.video.title || data.video.id)}</h2><button id="back">Back</button></div>
    <dl><dt>Provider</dt><dd>${esc(data.video.provider)}</dd><dt>Privacy</dt><dd>${esc(data.video.privacy)}</dd>
    <dt>Embed URL</dt><dd><code>${esc(data.iframeUrl)}</code></dd></dl>
    <div class="actions"><button id="copy-detail">Copy URL</button><button id="retry-video">Retry/re-encode</button><button id="delete-video" class="danger">Delete video</button></div></section>
    <section class="panel"><h2>Versions</h2><div class="table-wrap"><table><thead><tr><th>Created</th><th>Status</th><th>Source</th><th>Stored</th><th>Renditions</th><th>Error</th><th></th></tr></thead>
    <tbody>${data.versions.map((version) => `<tr><td>${esc(version.created_at)}</td><td><span class="pill">${esc(version.status)}</span></td>
      <td>${version.source_size ? bytes(Number(version.source_size)) : "—"}</td><td>${version.storage_bytes ? bytes(Number(version.storage_bytes)) : "—"}</td>
      <td>${esc(version.renditions)}</td><td>${esc(version.error || "—")}</td>
      <td>${version.status === "ready" && version.id !== data.video.current_version_id ? `<button data-rollback="${esc(version.id)}">Rollback</button>` : version.id === data.video.current_version_id ? "Current" : ""}</td></tr>`).join("")}</tbody></table></div></section>`;
  document.querySelector("#back")?.addEventListener("click", () => void loadVideos());
  document.querySelector("#copy-detail")?.addEventListener("click", () => {
    void navigator.clipboard.writeText(data.iframeUrl);
    flash("Iframe URL copied");
  });
  document.querySelector("#retry-video")?.addEventListener("click", async () => {
    await request(`/videos/${id}/retry`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    flash("Re-encode queued");
    await loadVideo(id);
  });
  document.querySelector("#delete-video")?.addEventListener("click", async () => {
    if (!confirm(`Permanently delete video ${id} and every retained version?`)) return;
    await request(`/videos/${id}`, { method: "DELETE" });
    flash("Video deleted");
    await loadVideos();
  });
  document.querySelectorAll<HTMLButtonElement>("[data-rollback]").forEach((button) => button.addEventListener("click", async () => {
    await request(`/videos/${id}/rollback`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ versionId: button.dataset.rollback }),
    });
    flash("Version is live");
    await loadVideo(id);
  }));
}

async function loadImports(): Promise<void> {
  const data = await request<{ imports: ImportRecord[] }>("/imports");
  content.innerHTML = `<section class="panel">
    <h2>Import complete Vimeo library</h2>
    <p>Credentials are encrypted before storage and automatically removed after completion or seven days.</p>
    <form id="import-form"><label>Vimeo app ID<input name="appId" required autocomplete="off"></label>
    <label>Personal access token<input name="accessToken" type="password" required autocomplete="off"></label>
    <button type="submit">Scan library</button></form></section>
    <section class="panel"><div class="panel-head"><h2>Imports</h2><button id="refresh-imports">Refresh</button></div>
    <div id="imports">${data.imports.map(importCard).join("") || "No imports yet."}</div></section>`;
  document.querySelector("#refresh-imports")?.addEventListener("click", () => void loadImports());
  document.querySelector<HTMLFormElement>("#import-form")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget as HTMLFormElement);
    await request("/imports/vimeo", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ appId: form.get("appId"), accessToken: form.get("accessToken") }),
    });
    flash("Scan started; it continues if this page closes");
    await loadImports();
  });
  document.querySelectorAll<HTMLButtonElement>("[data-start-import]").forEach((button) => button.addEventListener("click", async () => {
    await request(`/imports/${button.dataset.startImport}/start`, { method: "POST" });
    await loadImports();
  }));
  document.querySelectorAll<HTMLButtonElement>("[data-view-import]").forEach((button) =>
    button.addEventListener("click", () => void loadImport(button.dataset.viewImport!)));
}

function importCard(item: ImportRecord): string {
  const projectedTotal = item.total_bytes + item.projected_stream_bytes;
  return `<article class="import-card"><div><strong>${esc(item.id)}</strong><span class="pill">${esc(item.status)}</span></div>
    <dl><dt>Videos</dt><dd>${item.total_items}</dd><dt>Source</dt><dd>${bytes(item.total_bytes)} / ${duration(item.total_duration_seconds)}</dd>
    <dt>Projected adaptive</dt><dd>${bytes(item.projected_stream_bytes)}</dd><dt>Projected retained total</dt><dd>${bytes(projectedTotal)}</dd>
    <dt>Progress</dt><dd>${item.completed_items} ready, ${item.skipped_items} skipped, ${item.failed_items} failed</dd></dl>
    ${item.error ? `<p class="warning">${esc(item.error)}</p>` : ""}
    <div class="actions"><button data-view-import="${esc(item.id)}">View items</button>
    ${item.status === "awaiting_confirmation" ? `<span><span class="warning">This estimate retains originals and adaptive renditions. R2 storage, Class A/B operations, and container compute are usage-billed.</span> <button data-start-import="${esc(item.id)}">Confirm and import all</button></span>` : ""}</div>
  </article>`;
}

async function loadImport(id: string): Promise<void> {
  const data = await request<{
    import: ImportRecord;
    items: Array<Record<string, unknown>>;
  }>(`/imports/${id}`);
  content.innerHTML = `<section class="panel"><div class="panel-head"><h2>Vimeo import ${esc(id)}</h2><button id="back-imports">Back</button></div>
    <p><span class="pill">${esc(data.import.status)}</span> ${data.import.completed_items} ready,
      ${data.import.skipped_items} skipped, ${data.import.failed_items} failed</p>
    ${["awaiting_confirmation", "running", "complete"].includes(data.import.status) ? `<button id="queue-missing">Queue missing versions</button>` : ""}
    ${data.import.error ? `<p class="warning">${esc(data.import.error)}</p>` : ""}
    ${data.import.status === "awaiting_confirmation" ? `<details><summary>Attach resolved public HLS sources</summary>
      <form id="source-form"><label>Source JSON<textarea name="sources" rows="8" required
        placeholder='[{"videoId":"123456789","url":"https://…vimeocdn.com/…"}]'></textarea></label>
        <button type="submit">Attach sources</button></form></details>` : ""}</section>
    <section class="panel"><h2>Videos</h2><div class="table-wrap"><table><thead><tr>
      <th>ID</th><th>Title</th><th>Privacy</th><th>Source</th><th>Status</th><th>Error</th>
    </tr></thead><tbody>${data.items.map((item) => `<tr>
      <td><code>${esc(item.video_id)}</code></td><td>${esc(item.title)}</td><td>${esc(item.privacy)}</td>
      <td>${esc(item.source_kind || "unavailable")}${item.source_bytes ? ` / ${bytes(Number(item.source_bytes))}` : ""}</td>
      <td><span class="pill">${esc(item.status)}</span></td><td>${esc(item.error || "—")}</td>
    </tr>`).join("") || `<tr><td colspan="6">The scan has not returned any videos yet.</td></tr>`}</tbody></table></div></section>`;
  document.querySelector("#back-imports")?.addEventListener("click", () => void loadImports());
  document.querySelector("#queue-missing")?.addEventListener("click", async () => {
    const result = await request<{ queued: number }>(`/imports/${id}/queue-missing`, { method: "POST" });
    flash(`${result.queued} missing videos queued`);
    await loadImport(id);
  });
  document.querySelector<HTMLFormElement>("#source-form")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget as HTMLFormElement);
    const sources = JSON.parse(String(form.get("sources") ?? "[]")) as unknown;
    await request(`/imports/${id}/sources`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sources }),
    });
    flash("Public HLS sources attached");
    await loadImport(id);
  });
}

function uploadView(): void {
  content.innerHTML = `<section class="panel"><h2>Upload video</h2><p>Manual uploads are limited to 2 GiB and 15 minutes. Files upload in resumable 16 MiB chunks.</p>
    <form id="upload-form"><label>Video ID<input name="videoId" required pattern="[A-Za-z0-9_-]+"></label>
    <label>Title<input name="title"></label><label>File<input name="file" type="file" accept="video/*,.mkv,.avi,.ts" required></label>
    <label>Duration in seconds<input name="duration" type="number" min="0.01" max="900" step="0.01" required></label>
    <label class="check"><input name="replace" type="checkbox"> Replace existing ID</label><button>Upload and encode</button></form>
    <progress id="progress" value="0" max="1" hidden></progress></section>`;
  document.querySelector<HTMLFormElement>("#upload-form")!.addEventListener("submit", (event) => void upload(event));
}

async function upload(event: SubmitEvent): Promise<void> {
  event.preventDefault();
  const formElement = event.currentTarget as HTMLFormElement;
  const form = new FormData(formElement);
  const file = form.get("file") as File;
  const created = await request<{ uploadId: string; partSize: number }>("/uploads", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ videoId: form.get("videoId"), title: form.get("title"), filename: file.name,
      contentType: file.type || "application/octet-stream", size: file.size, durationSeconds: Number(form.get("duration")),
      replace: form.get("replace") === "on" }),
  });
  const progress = document.querySelector<HTMLProgressElement>("#progress")!;
  progress.hidden = false;
  const count = Math.ceil(file.size / created.partSize);
  for (let index = 0; index < count; index += 1) {
    const chunk = file.slice(index * created.partSize, Math.min(file.size, (index + 1) * created.partSize));
    await request(`/uploads/${created.uploadId}/parts/${index + 1}`, { method: "PUT", body: chunk });
    progress.value = (index + 1) / count;
  }
  await request(`/uploads/${created.uploadId}/complete`, { method: "POST" });
  flash("Upload complete; encoding continues in the background");
  await loadVideos();
}

function flash(message: string): void {
  statusToast.textContent = message;
  statusToast.classList.add("show");
  setTimeout(() => statusToast.classList.remove("show"), 3000);
}

addEventListener("unhandledrejection", (event: PromiseRejectionEvent) => flash(event.reason instanceof Error ? event.reason.message : String(event.reason)));
document.querySelectorAll<HTMLButtonElement>("[data-view]").forEach((button) => button.addEventListener("click", () => {
  document.querySelectorAll("[data-view]").forEach((item) => item.classList.remove("active"));
  button.classList.add("active");
  if (button.dataset.view === "imports") void loadImports();
  else if (button.dataset.view === "upload") uploadView();
  else void loadVideos();
}));
void loadVideos();
