import { useEffect, useState } from 'react';
import { Button } from '@librechat/client';
import { harnessRunService, request } from 'librechat-data-provider';
import {
  Download,
  Eye,
  FileSpreadsheet,
  FileText,
  Image as ImageIcon,
  Loader2,
  X,
} from 'lucide-react';
import type { HarnessArtifactRef } from 'librechat-data-provider';

const SAFE_PREVIEW_IMAGE_RE = /\.(png|jpe?g|webp|gif)$/i;

const COPY = {
  sectionLabel: '任务产出文件',
  closePreview: '关闭预览',
} as const;

function artifactId(item: HarnessArtifactRef): string | null {
  const id = item.file_id || item.id;
  return typeof id === 'string' && id.trim() ? id.trim() : null;
}

function formatBytes(bytes?: number | null): string | null {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function ArtifactIcon({ name }: { name: string }) {
  if (SAFE_PREVIEW_IMAGE_RE.test(name)) {
    return <ImageIcon className="text-text-secondary h-4 w-4 shrink-0" aria-hidden="true" />;
  }
  if (/\.(xlsx?|csv|tsv)$/i.test(name)) {
    return <FileSpreadsheet className="text-text-secondary h-4 w-4 shrink-0" aria-hidden="true" />;
  }
  return <FileText className="text-text-secondary h-4 w-4 shrink-0" aria-hidden="true" />;
}

export default function RunArtifactCards({
  runId,
  artifacts,
}: {
  runId: string;
  artifacts: HarnessArtifactRef[];
}) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [preview, setPreview] = useState<{ name: string; url: string } | null>(null);

  useEffect(() => {
    return () => {
      if (preview?.url) URL.revokeObjectURL(preview.url);
    };
  }, [preview]);

  const validItems = artifacts.filter((item) => Boolean(artifactId(item) && item.name));
  if (!runId || validItems.length === 0) return null;

  async function handleDownload(item: HarnessArtifactRef) {
    const fileId = artifactId(item);
    if (!fileId || busyId) return;
    setBusyId(fileId);
    setDownloadError(null);
    try {
      const res = await request.authenticatedFetch(
        harnessRunService.artifactUrl(runId, fileId, false),
      );
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const blob = await res.blob();
      const objectUrl = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = objectUrl;
      anchor.download = item.name;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    } catch {
      setDownloadError(`文件“${item.name}”下载失败，请稍后重试。`);
    } finally {
      setBusyId(null);
    }
  }

  async function handlePreview(item: HarnessArtifactRef) {
    const fileId = artifactId(item);
    if (!fileId || busyId) return;
    setBusyId(fileId);
    setDownloadError(null);
    try {
      const res = await request.authenticatedFetch(
        harnessRunService.artifactUrl(runId, fileId, true),
      );
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const blob = await res.blob();
      const objectUrl = URL.createObjectURL(blob);
      setPreview((prev) => {
        if (prev?.url) URL.revokeObjectURL(prev.url);
        return { name: item.name, url: objectUrl };
      });
    } catch {
      setDownloadError(`图片“${item.name}”预览加载失败，请直接下载查看。`);
    } finally {
      setBusyId(null);
    }
  }

  return (
    <section
      aria-label={COPY.sectionLabel}
      data-testid="harness-artifact-cards"
      className="mt-2 space-y-2"
    >
      <div className="flex flex-wrap gap-2">
        {validItems.map((item) => {
          const fileId = artifactId(item)!;
          const isImage = SAFE_PREVIEW_IMAGE_RE.test(item.name);
          const sizeText = formatBytes(item.bytes);
          const isBusy = busyId === fileId;
          return (
            <div
              key={fileId}
              className="border-border-light bg-surface-primary flex max-w-full min-w-0 items-center gap-2 rounded-xl border px-3 py-2 text-xs sm:max-w-xs"
            >
              <ArtifactIcon name={item.name} />
              <div className="min-w-0 flex-1">
                <div className="truncate font-medium" title={item.name}>
                  {item.name}
                </div>
                {sizeText && <div className="text-text-secondary text-2xs">{sizeText}</div>}
              </div>
              {isImage && (
                <Button
                  type="button"
                  size="icon"
                  variant="nav"
                  aria-label={`预览 ${item.name}`}
                  disabled={isBusy}
                  onClick={() => void handlePreview(item)}
                >
                  {isBusy ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Eye className="h-3.5 w-3.5" />
                  )}
                </Button>
              )}
              <Button
                type="button"
                size="icon"
                variant="nav"
                aria-label={`下载 ${item.name}`}
                disabled={isBusy}
                onClick={() => void handleDownload(item)}
              >
                {isBusy ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Download className="h-3.5 w-3.5" />
                )}
              </Button>
            </div>
          );
        })}
      </div>

      {downloadError && (
        <p role="alert" className="text-text-secondary text-xs">
          {downloadError}
        </p>
      )}

      {preview && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`预览 ${preview.name}`}
          className="bg-surface-canvas/90 fixed inset-0 z-50 flex items-center justify-center p-4"
          onClick={() => {
            URL.revokeObjectURL(preview.url);
            setPreview(null);
          }}
        >
          <div
            className="bg-surface-primary border-border-light relative max-h-screen max-w-4xl overflow-hidden rounded-xl border p-3 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-2 flex items-center justify-between gap-4">
              <span className="truncate text-sm font-medium">{preview.name}</span>
              <Button
                type="button"
                size="icon"
                variant="nav"
                aria-label={COPY.closePreview}
                onClick={() => {
                  URL.revokeObjectURL(preview.url);
                  setPreview(null);
                }}
              >
                <X className="h-4 w-4" />
              </Button>
            </div>
            <img
              src={preview.url}
              alt={preview.name}
              className="max-h-[76vh] max-w-full rounded object-contain"
            />
          </div>
        </div>
      )}
    </section>
  );
}
