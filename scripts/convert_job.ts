/**
 * Stateless MuseScore Studio 4.7.7 conversion worker (`my-musescore-org/my-musescore-worker`).
 * - Claims one queued job from the Cloudflare Worker Proxy using `X-Worker-Secret`.
 * - Downloads `.mscz` + optional custom fonts from private Google Drive.
 * - Injects XML-escaped MuseScore #7 copyright footer into working `.mscx` `<Style>`
 *   (and applies defense-in-depth SVG footer stamping).
 * - Exports SVG pages, MIDI, mpos/spos positions, and PDF using argument arrays only.
 * - Gzips viewer bundle (`.json.gz`) and uploads outputs privately to Google Drive.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DRIVE_ID_RE = /^[A-Za-z0-9_-]{10,120}$/;

const LICENSE_LABELS: Record<string, string> = {
  all_rights_reserved: "All Rights Reserved",
  original_work: "Original Work",
  original_arrangement: "Original Arrangement",
  public_domain: "Public Domain",
  cc_by: "CC BY",
  cc_by_nc: "CC BY-NC",
  cc_by_sa: "CC BY-SA",
};

export interface ClaimedJob {
  jobId: string;
  scoreId: string;
  msczDriveId: string;
  customFontDriveIds: Array<{ fileName: string; driveFileId: string }>;
  copyrightEnabled: boolean;
  copyrightOwnerName: string | null;
  copyrightYear: number | null;
  copyrightLicense: string | null;
  accessToken: string;
}

export interface RenderedArtifacts {
  bundlePath: string;
  bundleName: string;
  pdfPath: string | null;
  pdfName: string;
}

export interface WorkerDeps {
  claimJob: (jobId?: string, githubRunId?: string | null) => Promise<ClaimedJob>;
  downloadDriveFile: (
    fileId: string,
    accessToken: string,
    destPath: string,
  ) => Promise<void>;
  renderScore: (input: {
    msczPath: string;
    outDir: string;
    customFontPaths: string[];
    copyrightFooter: string | null;
    onProgress?: (percent: number, stage: string) => Promise<void>;
  }) => Promise<RenderedArtifacts>;
  uploadPrivateDriveFile: (input: {
    localPath: string;
    name: string;
    mimeType: string;
    accessToken: string;
  }) => Promise<string>;
  reportProgress?: (payload: {
    job_id: string;
    percent: number;
    stage: string;
  }) => Promise<void>;
  reportComplete: (payload: {
    job_id: string;
    success: boolean;
    pdf_drive_id?: string;
    bundle_drive_id?: string;
    error_message?: string;
  }) => Promise<void>;
  maskSecret?: (value: string) => void;
}

export function validateProxyBaseUrl(
  rawUrl: string,
  allowLoopbackHttp = false,
): string {
  const parsed = new URL(rawUrl.trim());
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("WORKER_PROXY_URL must not contain credentials, query, or hash.");
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1";
  if (parsed.protocol === "https:") {
    return parsed.origin;
  }
  if (parsed.protocol === "http:" && allowLoopbackHttp && isLoopback) {
    return parsed.origin;
  }
  throw new Error("WORKER_PROXY_URL must use HTTPS.");
}

export function escapeXmlText(input: string): string {
  return input
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export function isSafeArchivePath(entryName: string): boolean {
  const normalized = entryName.replaceAll("\\", "/");
  if (!normalized || normalized.startsWith("/")) return false;
  if (normalized.includes("\0")) return false;
  if (/^[A-Za-z]:/.test(normalized)) return false;
  if (normalized.split("/").some((seg) => seg === "..")) return false;
  return true;
}

export function formatCopyrightFooter(job: {
  copyrightEnabled: boolean;
  copyrightOwnerName: string | null;
  copyrightYear: number | null;
  copyrightLicense: string | null;
}): string | null {
  if (!job.copyrightEnabled) return null;
  const owner = (job.copyrightOwnerName ?? "").trim().slice(0, 120);
  const year = job.copyrightYear;
  if (!owner || typeof year !== "number" || year < 1900 || year > 2200) {
    return null;
  }
  const licenseLabel =
    LICENSE_LABELS[job.copyrightLicense ?? "all_rights_reserved"] ??
    "All Rights Reserved";
  return `© ${owner} — ${year} | ${licenseLabel}`;
}

/**
 * Injects MuseScore #7 copyright footer tags into the `.mscx` `<Style>` block
 * so MuseScore Studio 4.7.7 renders vector footers natively on SVG and PDF pages.
 */
export function injectMscxCopyrightFooter(
  mscxXml: string,
  footerText: string,
): string {
  const safe = escapeXmlText(footerText);
  const snippet =
    `<showFooter>1</showFooter>` +
    `<footerOddEven>0</footerOddEven>` +
    `<oddFooterC>${safe}</oddFooterC>` +
    `<evenFooterC>${safe}</evenFooterC>`;

  if (/<Style>/i.test(mscxXml)) {
    const cleaned = mscxXml
      .replace(/<showFooter>[\s\S]*?<\/showFooter>/gi, "")
      .replace(/<footerOddEven>[\s\S]*?<\/footerOddEven>/gi, "")
      .replace(/<oddFooterC>[\s\S]*?<\/oddFooterC>/gi, "")
      .replace(/<evenFooterC>[\s\S]*?<\/evenFooterC>/gi, "");
    return cleaned.replace(/<Style>/i, `<Style>\n${snippet}\n`);
  }
  return mscxXml;
}

/**
 * Defense-in-depth SVG footer stamper (guarantees XML-escaped copyright text
 * appears on every exported SVG page).
 */
export function stampSvgCopyrightFooter(
  svgXml: string,
  footerText: string,
): string {
  const safe = escapeXmlText(footerText);
  const footerNode =
    `<text x="50%" y="98%" text-anchor="middle" font-size="28" fill="#5b6d82" data-musescore-copyright="7">${safe}</text>`;
  if (svgXml.includes("data-musescore-copyright=\"7\"")) return svgXml;
  const idx = svgXml.lastIndexOf("</svg>");
  if (idx < 0) return svgXml;
  return `${svgXml.slice(0, idx)}${footerNode}\n${svgXml.slice(idx)}`;
}

export function sortSvgPageNames(names: string[]): string[] {
  return [...names].sort((a, b) =>
    a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" })
  );
}

export function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 8192;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

export async function gzipUtf8(input: string): Promise<Uint8Array> {
  const stream = new Blob([new TextEncoder().encode(input)])
    .stream()
    .pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export function sanitizeErrorCode(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (msg.includes("DRIVE_DOWNLOAD")) return "DRIVE_DOWNLOAD_FAILED";
  if (msg.includes("UNSAFE_ZIP")) return "UNSAFE_MSCZ_ARCHIVE";
  if (msg.includes("SVG_EXPORT_EMPTY")) return "SVG_EXPORT_EMPTY";
  if (msg.includes("MIDI")) return "MIDI_EXPORT_FAILED";
  if (msg.includes("PDF")) return "PDF_EXPORT_FAILED";
  if (msg.includes("timeout")) return "CONVERSION_TIMED_OUT";
  return "CONVERSION_FAILED";
}

export async function runConvertJob(
  options: { jobId?: string; githubRunId?: string | null },
  deps: WorkerDeps,
): Promise<void> {
  if (options.jobId && !UUID_RE.test(options.jobId)) {
    throw new Error("INVALID_JOB_ID_UUID");
  }

  let claimed: ClaimedJob | null = null;
  let reportingComplete = false;
  try {
    claimed = await deps.claimJob(options.jobId, options.githubRunId ?? null);
    if (!UUID_RE.test(claimed.jobId) || !DRIVE_ID_RE.test(claimed.msczDriveId)) {
      throw new Error("INVALID_CLAIMED_JOB_FIELDS");
    }
    if (/[\x00-\x1f\x7f]/.test(claimed.accessToken)) {
      throw new Error("INVALID_ACCESS_TOKEN");
    }
    deps.maskSecret?.(claimed.accessToken);
    console.log("[my-musescore-worker] stage: claimed");

    const emitProgress = async (percent: number, stage: string) => {
      if (!deps.reportProgress || !claimed) return;
      await deps
        .reportProgress({ job_id: claimed.jobId, percent, stage })
        .catch(() => {});
    };

    const tmpDir = await Deno.makeTempDir({ prefix: "mymusescore_" });
    try {
      const msczPath = `${tmpDir}/input.mscz`;
      const outDir = `${tmpDir}/out`;
      await Deno.mkdir(outDir, { recursive: true, mode: 0o700 });

      await emitProgress(25, "downloading");
      await deps.downloadDriveFile(
        claimed.msczDriveId,
        claimed.accessToken,
        msczPath,
      );

      const customFontPaths: string[] = [];
      for (let i = 0; i < claimed.customFontDriveIds.length; i++) {
        const font = claimed.customFontDriveIds[i];
        if (!DRIVE_ID_RE.test(font.driveFileId)) continue;
        const ext = font.fileName.toLowerCase().endsWith(".otf") ? "otf" : "ttf";
        const dest = `${tmpDir}/font_${i}.${ext}`;
        await deps.downloadDriveFile(font.driveFileId, claimed.accessToken, dest);
        customFontPaths.push(dest);
      }
      console.log("[my-musescore-worker] stage: downloaded");

      const footer = formatCopyrightFooter(claimed);
      const rendered = await deps.renderScore({
        msczPath,
        outDir,
        customFontPaths,
        copyrightFooter: footer,
        onProgress: emitProgress,
      });
      console.log("[my-musescore-worker] stage: rendered");

      await emitProgress(94, "uploading");
      const bundleDriveId = await deps.uploadPrivateDriveFile({
        localPath: rendered.bundlePath,
        name: rendered.bundleName,
        mimeType: "application/gzip",
        accessToken: claimed.accessToken,
      });
      if (!DRIVE_ID_RE.test(bundleDriveId)) {
        throw new Error("INVALID_UPLOADED_BUNDLE_ID");
      }

      let pdfDriveId: string | undefined;
      if (rendered.pdfPath) {
        pdfDriveId = await deps.uploadPrivateDriveFile({
          localPath: rendered.pdfPath,
          name: rendered.pdfName,
          mimeType: "application/pdf",
          accessToken: claimed.accessToken,
        });
        if (!DRIVE_ID_RE.test(pdfDriveId)) {
          throw new Error("INVALID_UPLOADED_PDF_ID");
        }
      }
      console.log("[my-musescore-worker] stage: uploaded");

      reportingComplete = true;
      await deps.reportComplete({
        job_id: claimed.jobId,
        success: true,
        bundle_drive_id: bundleDriveId,
        ...(pdfDriveId ? { pdf_drive_id: pdfDriveId } : {}),
      });
      console.log("[my-musescore-worker] stage: completed");
    } finally {
      await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
    }
  } catch (err) {
    const code = sanitizeErrorCode(err);
    console.error("[my-musescore-worker]", code);
    if (claimed && !reportingComplete) {
      await deps
        .reportComplete({
          job_id: claimed.jobId,
          success: false,
          error_message: code,
        })
        .catch(() => {});
    }
    throw err;
  }
}

async function execChecked(cmd: string, args: string[], cwd?: string): Promise<string> {
  const result = await new Deno.Command(cmd, {
    args,
    cwd,
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!result.success) {
    const errText = new TextDecoder().decode(result.stderr).slice(0, 300);
    throw new Error(`CMD_FAILED_${cmd}: ${errText}`);
  }
  return new TextDecoder().decode(result.stdout);
}

async function defaultRenderScore(input: {
  msczPath: string;
  outDir: string;
  customFontPaths: string[];
  copyrightFooter: string | null;
  onProgress?: (percent: number, stage: string) => Promise<void>;
}): Promise<RenderedArtifacts> {
  const mscoreBin = Deno.env.get("MSCORE_BIN") ?? "mscore";
  await input.onProgress?.(35, "preparing");

  if (input.customFontPaths.length > 0) {
    const home = Deno.env.get("HOME") ?? "/tmp";
    const fontDir = `${home}/.local/share/fonts/mymusescore_job`;
    await Deno.mkdir(fontDir, { recursive: true });
    for (const fp of input.customFontPaths) {
      const name = fp.split("/").pop() ?? "font.ttf";
      await Deno.copyFile(fp, `${fontDir}/${name}`);
    }
    await execChecked("fc-cache", ["-f", fontDir]);
  }

  let workingMscz = input.msczPath;
  if (input.copyrightFooter) {
    const unpackDir = `${input.outDir}/unpacked`;
    await Deno.mkdir(unpackDir, { recursive: true });
    const listing = await execChecked("unzip", ["-Z1", input.msczPath]);
    for (const entry of listing.split("\n").map((l) => l.trim()).filter(Boolean)) {
      if (!isSafeArchivePath(entry)) throw new Error("UNSAFE_ZIP_ENTRY");
    }
    await execChecked("unzip", ["-q", "-o", input.msczPath, "-d", unpackDir]);
    for await (const entry of Deno.readDir(unpackDir)) {
      if (entry.isFile && entry.name.toLowerCase().endsWith(".mscx")) {
        const mscxPath = `${unpackDir}/${entry.name}`;
        const xml = await Deno.readTextFile(mscxPath);
        await Deno.writeTextFile(
          mscxPath,
          injectMscxCopyrightFooter(xml, input.copyrightFooter),
        );
      }
    }
    workingMscz = `${input.outDir}/stamped.mscz`;
    await execChecked("zip", ["-q", "-r", workingMscz, "."], unpackDir);
  }

  const runMscore = (outFile: string) =>
    execChecked("xvfb-run", ["-a", mscoreBin, "-o", outFile, workingMscz]);

  const svgBase = `${input.outDir}/page.svg`;
  const midiPath = `${input.outDir}/score.mid`;
  const mposPath = `${input.outDir}/positions.mpos`;
  const sposPath = `${input.outDir}/positions.spos`;
  const pdfPath = `${input.outDir}/score.pdf`;

  await input.onProgress?.(45, "exporting_svg");
  await runMscore(svgBase);
  await input.onProgress?.(60, "exporting_midi");
  await runMscore(midiPath);
  await input.onProgress?.(70, "exporting_positions");
  await runMscore(mposPath);
  await runMscore(sposPath);
  await input.onProgress?.(80, "exporting_pdf");
  await runMscore(pdfPath);

  await input.onProgress?.(88, "packaging");

  const svgPages: string[] = [];
  const entries: string[] = [];
  for await (const e of Deno.readDir(input.outDir)) {
    if (e.isFile && /^page.*\.svg$/i.test(e.name)) entries.push(e.name);
  }
  const sortedEntries = sortSvgPageNames(entries);
  if (sortedEntries.length === 0) {
    throw new Error("SVG_EXPORT_EMPTY");
  }
  for (const name of sortedEntries) {
    let svg = await Deno.readTextFile(`${input.outDir}/${name}`);
    if (input.copyrightFooter) {
      svg = stampSvgCopyrightFooter(svg, input.copyrightFooter);
    }
    svgPages.push(svg);
  }

  const midiBytes = await Deno.readFile(midiPath);
  const bundlePayload = JSON.stringify({
    version: 1,
    copyrightFooter: input.copyrightFooter,
    pages: svgPages,
    midiBase64: bytesToBase64(midiBytes),
    mpos: await Deno.readTextFile(mposPath).catch(() => ""),
    spos: await Deno.readTextFile(sposPath).catch(() => ""),
  });

  const compressed = await gzipUtf8(bundlePayload);
  console.log(
    `[my-musescore-worker] svg_pages=${svgPages.length} bundle_gzip_bytes=${compressed.byteLength}`,
  );
  const bundlePath = `${input.outDir}/bundle.json.gz`;
  await Deno.writeFile(bundlePath, compressed);

  return {
    bundlePath,
    bundleName: "bundle.json.gz",
    pdfPath,
    pdfName: "score.pdf",
  };
}

if (import.meta.main) {
  const proxyOrigin = validateProxyBaseUrl(
    Deno.env.get("WORKER_PROXY_URL") ?? "",
  );
  const workerSecret = (Deno.env.get("GDRIVE_WORKER_SECRET") ?? "").trim();
  if (!workerSecret) throw new Error("GDRIVE_WORKER_SECRET missing.");

  const jobId = Deno.env.get("JOB_ID")?.trim() || undefined;
  const githubRunId = Deno.env.get("GITHUB_RUN_ID")?.trim() || null;

  await runConvertJob(
    { jobId, githubRunId },
    {
      maskSecret: (v) => {
        if (Deno.env.get("GITHUB_ACTIONS") === "true" && v) {
          console.log(`::add-mask::${v}`);
        }
      },
      claimJob: async (id, runId) => {
        const res = await fetch(`${proxyOrigin}/api/worker/claim`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-worker-secret": workerSecret,
          },
          body: JSON.stringify({ job_id: id, github_run_id: runId }),
        });
        if (!res.ok) throw new Error(`CLAIM_FAILED_${res.status}`);
        return (await res.json()) as ClaimedJob;
      },
      downloadDriveFile: async (fileId, accessToken, destPath) => {
        if (!DRIVE_ID_RE.test(fileId)) throw new Error("DRIVE_DOWNLOAD_INVALID_ID");
        const res = await fetch(
          `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`,
          { headers: { Authorization: `Bearer ${accessToken}` } },
        );
        if (!res.ok) throw new Error(`DRIVE_DOWNLOAD_${res.status}`);
        const bytes = new Uint8Array(await res.arrayBuffer());
        await Deno.writeFile(destPath, bytes);
      },
      renderScore: defaultRenderScore,
      uploadPrivateDriveFile: async ({ localPath, name, mimeType, accessToken }) => {
        const bytes = await Deno.readFile(localPath);
        const boundary = `mmw_${crypto.randomUUID().replaceAll("-", "")}`;
        const enc = new TextEncoder();
        const head = enc.encode(
          `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ name, mimeType })}\r\n--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`,
        );
        const tail = enc.encode(`\r\n--${boundary}--`);
        const buf = new Uint8Array(head.byteLength + bytes.byteLength + tail.byteLength);
        buf.set(head, 0);
        buf.set(bytes, head.byteLength);
        buf.set(tail, head.byteLength + bytes.byteLength);

        const res = await fetch(
          "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id",
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${accessToken}`,
              "content-type": `multipart/related; boundary=${boundary}`,
            },
            body: buf,
          },
        );
        if (!res.ok) throw new Error(`DRIVE_UPLOAD_${res.status}`);
        const data = (await res.json()) as { id?: string };
        if (!data.id) throw new Error("DRIVE_UPLOAD_MISSING_ID");
        return data.id;
      },
      reportProgress: async (payload) => {
        const res = await fetch(`${proxyOrigin}/api/worker/progress`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-worker-secret": workerSecret,
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(8000),
        });
        if (!res.ok) throw new Error(`REPORT_PROGRESS_${res.status}`);
      },
      reportComplete: async (payload) => {
        const res = await fetch(`${proxyOrigin}/api/worker/complete`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-worker-secret": workerSecret,
          },
          body: JSON.stringify(payload),
        });
        if (!res.ok) throw new Error(`REPORT_COMPLETE_${res.status}`);
      },
    },
  );
}
