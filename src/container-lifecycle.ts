type DestroyLogger = (event: string, details: Record<string, unknown>) => void;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Container cleanup must never turn a completed encode into a retry. A retry
 * would repeat expensive FFmpeg work, while the independent Workflow cleanup
 * and the Container idle watchdog can still remove an instance whose first
 * destroy call failed.
 */
export async function destroyBestEffort(
  destroy: () => Promise<void>,
  details: Record<string, unknown>,
  log: DestroyLogger = (event, fields) => console.error(event, fields),
): Promise<void> {
  try {
    await destroy();
  } catch (error) {
    log("ffmpeg_container_destroy_failed", { ...details, message: errorMessage(error) });
  }
}

export async function runWithImmediateDestroy<T>(
  operation: () => Promise<T>,
  destroy: () => Promise<void>,
  details: Record<string, unknown>,
  log?: DestroyLogger,
): Promise<T> {
  try {
    return await operation();
  } finally {
    await destroyBestEffort(destroy, details, log);
  }
}
