/**
 * Stateless MuseScore Studio 4.7.7 conversion worker (`my-musescore-org/my-musescore-worker`).
 * - Claims one queued job from the Cloudflare Worker Proxy using `X-Worker-Secret`.
 * - Downloads `.mscz` + optional custom fonts from private Google Drive.
 * - Injects XML-escaped MuseScore #7 copyright footer into working `.mscx` `<Style>`
 *   (and applies defense-in-depth SVG footer stamping).
 * - Rewrites a temporary `.mscz` copy strictly for MIDI export so `<tuning>`,
 *   MS4 `0¢` microtonal accidentals (Arabic quarter-tones, HEJI), and
 *   `<MeasureRepeat>` bars emit accurate MIDI pitch bends.
 * - Extracts `keySignatures` (`<KeySym>` + MS4 `<CustDef>`) and measure-scoped
 *   `accidentals` from `.mscx` using `MPOS_SCALE = 12.0` timestamps.
 * - Exports SVG pages, MIDI, mpos/spos positions, and PDF using argument arrays only.
 * - Gzips viewer bundle (`.json.gz`) and uploads outputs privately to Google Drive.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DRIVE_ID_RE = /^[A-Za-z0-9_-]{10,120}$/;

export const MPOS_SCALE = 12.0;
const MAX_MSCZ_TEXT_ENTRY_BYTES = 16 * 1024 * 1024;
const MAX_SCORE_TIMELINE_RECTS = 50000;
const MAX_SCORE_KEY_SIGNATURES = 256;
const MAX_SCORE_ACCIDENTALS = 16384;
const MAX_RETAINED_LOCAL_ACCIDENTALS = MAX_SCORE_ACCIDENTALS * 2;
const MAX_KEY_SYM_BODY_CHARS = 4096;
const MAX_SCORE_DURATION_MS = 86_400_000;
const STRICT_NUMBER_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/;
const SAFE_KEY_SYM_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const DIATONIC_PITCH_CLASSES = [0, 2, 4, 5, 7, 9, 11] as const;
const TPC_CIRCLE_PITCH_CLASSES = [0, 7, 2, 9, 4, 11, 5] as const;
const GRACE_NOTE_TAG_RE = /<(?:acciaccatura|appoggiatura|grace[a-z0-9]*)\b/i;

const STANDARD_CANCELLATION_ACCIDENTALS = new Set<string>([
  "accidentalnatural",
  "accidentalflat",
  "accidentalsharp",
  "accidentaldoubleflat",
  "accidentaldoublesharp",
  "accidentalflatflat",
  "accidentalsharpsharp",
]);

/**
 * Canonical MuseScore 4.7.x accidental microtone table (total cents from natural).
 * Keys are lowercased `SymId` names.
 */
export const MS4_ACCIDENTAL_MICROTONE_CENTS: Readonly<Record<string, number>> = {
  // Gould arrows
  accidentalquartertoneflatarrowup: -50,
  accidentalthreequartertonesflatarrowdown: -150,
  accidentalquartertonesharpnaturalarrowup: 50,
  accidentalquartertoneflatnaturalarrowdown: -50,
  accidentalthreequartertonessharparrowup: 150,
  accidentalquartertonesharparrowdown: 50,
  accidentalfivequartertonessharparrowup: 250,
  accidentalthreequartertonessharparrowdown: 150,
  accidentalthreequartertonesflatarrowup: -150,
  accidentalfivequartertonesflatarrowdown: -250,
  accidentalarrowdown: -50,
  accidentalarrowup: 50,
  // Stein-Zimmermann
  accidentalquartertoneflatstein: -50,
  accidentalthreequartertonesflatzimmermann: -150,
  accidentalquartertonesharpstein: 50,
  accidentalthreequartertonessharpstein: 150,
  // Arabic / Turkish AEU
  accidentalquartertoneflatarabic: -50,
  accidentalquartertonesharparabic: 50,
  accidentalthreequartertonesflatarabic: -150,
  accidentalslashflat: -44,
  accidentalslashquartertoneflat: -44,
  accidentalbuyukmucennebflat: -89,
  accidentalbakiyeflat: -44,
  accidentalkucukmucennebsharp: 56,
  accidentalbuyukmucennebsharp: 89,
  // Helmholtz-Ellis (HEJI)
  accidentaldoubleflatonearrowdown: -221.5,
  accidentalflatonearrowdown: -121.5,
  accidentalnaturalonearrowdown: -21.5,
  accidentalsharponearrowdown: 78.5,
  accidentaldoublesharponearrowdown: 178.5,
  accidentaldoubleflatonearrowup: -178.5,
  accidentalflatonearrowup: -78.5,
  accidentalnaturalonearrowup: 21.5,
  accidentalsharponearrowup: 121.5,
  accidentaldoublesharponearrowup: 221.5,
  accidentaldoubleflattwoarrowsdown: -243,
  accidentalflattwoarrowsdown: -143,
  accidentalnaturaltwoarrowsdown: -43,
  accidentalsharptwoarrowsdown: 57,
  accidentaldoublesharptwoarrowsdown: 157,
  accidentaldoubleflattwoarrowsup: -157,
  accidentalflattwoarrowsup: -57,
  accidentalnaturaltwoarrowsup: 43,
  accidentalsharptwoarrowsup: 143,
  accidentaldoublesharptwoarrowsup: 243,
  accidentaldoubleflatthreearrowsdown: -264.5,
  accidentalflatthreearrowsdown: -164.5,
  accidentalnaturalthreearrowsdown: -64.5,
  accidentalsharpthreearrowsdown: 35.5,
  accidentaldoublesharpthreearrowsdown: 135.5,
  accidentaldoubleflatthreearrowsup: -135.5,
  accidentalflatthreearrowsup: -35.5,
  accidentalnaturalthreearrowsup: 64.5,
  accidentalsharpthreearrowsup: 164.5,
  accidentaldoublesharpthreearrowsup: 264.5,
  accidentalloweroneseptimalcomma: -27.3,
  accidentalraiseoneseptimalcomma: 27.3,
  accidentallowertwoseptimalcommas: -54.5,
  accidentalraisetwoseptimalcommas: 54.5,
  accidentalloweroneundecimalquartertone: -53.3,
  accidentalraiseoneundecimalquartertone: 53.3,
  accidentalloweronetridecimalquartertone: -65.3,
  accidentalraiseonetridecimalquartertone: 65.3,
  accidentalquarterflatequaltempered: -50,
  accidentalquartersharpequaltempered: 50,
  // HEJI combining schismas/commas
  accidentalcombininglower17schisma: -6.8,
  accidentalcombiningraise17schisma: 6.8,
  accidentalcombininglower19schisma: -3.4,
  accidentalcombiningraise19schisma: 3.4,
  accidentalcombininglower23limit29limitcomma: -16.5,
  accidentalcombiningraise23limit29limitcomma: 16.5,
  accidentalcombininglower31schisma: -1.7,
  accidentalcombiningraise31schisma: 1.7,
  accidentalcombininglower53limitcomma: -10.9,
  accidentalcombiningraise53limitcomma: 10.9,
  // Persian
  accidentalsori: 33,
  accidentalkoron: -67,
  // Wyschnegradsky
  accidentalwyschnegradsky10twelfthsflat: -167,
  accidentalwyschnegradsky10twelfthssharp: 167,
  accidentalwyschnegradsky11twelfthsflat: -183,
  accidentalwyschnegradsky11twelfthssharp: 183,
  accidentalwyschnegradsky1twelfthsflat: -17,
  accidentalwyschnegradsky1twelfthssharp: 17,
  accidentalwyschnegradsky2twelfthsflat: -33,
  accidentalwyschnegradsky2twelfthssharp: 33,
  accidentalwyschnegradsky3twelfthsflat: -50,
  accidentalwyschnegradsky3twelfthssharp: 50,
  accidentalwyschnegradsky4twelfthsflat: -67,
  accidentalwyschnegradsky4twelfthssharp: 67,
  accidentalwyschnegradsky5twelfthsflat: -83,
  accidentalwyschnegradsky5twelfthssharp: 83,
  accidentalwyschnegradsky7twelfthsflat: -117,
  accidentalwyschnegradsky7twelfthssharp: 117,
  accidentalwyschnegradsky8twelfthsflat: -133,
  accidentalwyschnegradsky8twelfthssharp: 133,
  accidentalwyschnegradsky9twelfthsflat: -150,
  accidentalwyschnegradsky9twelfthssharp: 150,
  // Sagittal
  accsagittal5v7kleismadown: -17,
  accsagittal5v7kleismaup: 17,
  accsagittal5commadown: -17,
  accsagittal5commaup: 17,
  accsagittal7commadown: -33,
  accsagittal7commaup: 33,
  accsagittal25smalldiesisdown: -33,
  accsagittal25smalldiesisup: 33,
  accsagittal35mediumdiesisdown: -50,
  accsagittal35mediumdiesisup: 50,
  accsagittal11mediumdiesisdown: -50,
  accsagittal11mediumdiesisup: 50,
  accsagittal11largediesisdown: -50,
  accsagittal11largediesisup: 50,
  accsagittal35largediesisdown: -50,
  accsagittal35largediesisup: 50,
  accsagittalflat25sup: -67,
  accsagittalsharp25sdown: 67,
  accsagittalflat7cup: -67,
  accsagittalsharp7cdown: 67,
  accsagittalflat5cup: -83,
  accsagittalsharp5cdown: 83,
  accsagittalflat5v7kup: -83,
  accsagittalsharp5v7kdown: 83,
  // Turkish EDO-53
  accidental1commaflat: -22.2,
  accidental1commasharp: 22.2,
  accidental2commaflat: -44.4,
  accidental2commasharp: 44.4,
  accidental3commaflat: -66.7,
  accidental3commasharp: 66.7,
  accidental4commaflat: -88.9,
  accidental5commasharp: 111.1,
};

/**
 * Accidentals whose built-in `centOffset` in MuseScore 4.7.x is `0¢`
 * (HEJI symbols plus Arabic quarter-tone subtypes verified empirically to export
 * `0.0¢` MIDI bend).
 */
const MS4_ZERO_CENT_ACCIDENTALS = new Set<string>([
  "accidentaldoubleflatonearrowdown",
  "accidentalflatonearrowdown",
  "accidentalnaturalonearrowdown",
  "accidentalsharponearrowdown",
  "accidentaldoublesharponearrowdown",
  "accidentaldoubleflatonearrowup",
  "accidentalflatonearrowup",
  "accidentalnaturalonearrowup",
  "accidentalsharponearrowup",
  "accidentaldoublesharponearrowup",
  "accidentaldoubleflattwoarrowsdown",
  "accidentalflattwoarrowsdown",
  "accidentalnaturaltwoarrowsdown",
  "accidentalsharptwoarrowsdown",
  "accidentaldoublesharptwoarrowsdown",
  "accidentaldoubleflattwoarrowsup",
  "accidentalflattwoarrowsup",
  "accidentalnaturaltwoarrowsup",
  "accidentalsharptwoarrowsup",
  "accidentaldoublesharptwoarrowsup",
  "accidentaldoubleflatthreearrowsdown",
  "accidentalflatthreearrowsdown",
  "accidentalnaturalthreearrowsdown",
  "accidentalsharpthreearrowsdown",
  "accidentaldoublesharpthreearrowsdown",
  "accidentaldoubleflatthreearrowsup",
  "accidentalflatthreearrowsup",
  "accidentalnaturalthreearrowsup",
  "accidentalsharpthreearrowsup",
  "accidentaldoublesharpthreearrowsup",
  "accidentalloweroneseptimalcomma",
  "accidentalraiseoneseptimalcomma",
  "accidentallowertwoseptimalcommas",
  "accidentalraisetwoseptimalcommas",
  "accidentalloweroneundecimalquartertone",
  "accidentalraiseoneundecimalquartertone",
  "accidentalloweronetridecimalquartertone",
  "accidentalraiseonetridecimalquartertone",
  "accidentalquarterflatequaltempered",
  "accidentalquartersharpequaltempered",
  "accidentalquartertoneflatarabic",
  "accidentalquartertonesharparabic",
  "accidentalthreequartertonesflatarabic",
]);

const LICENSE_LABELS: Record<string, string> = {
  all_rights_reserved: "All Rights Reserved",
  original_work: "Original Work",
  original_arrangement: "Original Arrangement",
  public_domain: "Public Domain",
  cc_by: "CC BY",
  cc_by_nc: "CC BY-NC",
  cc_by_sa: "CC BY-SA",
};

export interface ScoreTimelineRect {
  id: number;
  pageIndex: number;
  x: number;
  y: number;
  width: number;
  height: number;
  startMs: number;
  endMs: number;
}

export interface ScoreKeySignature {
  timeMs: number;
  fifths: number;
  microtones: Record<string, number>;
  microtoneSyms?: Record<string, string>;
}

export interface ScoreAccidentalEvent {
  startMs: number;
  endMs: number;
  pitchClass: number;
  cents: number;
  sym: string;
  midiNote?: number;
}

export interface ClaimedJob {
  jobId: string;
  scoreId: string;
  msczDriveId: string;
  scoreFolderId?: string | null;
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
    parentFolderId?: string | null;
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

export function stampSvgCopyrightFooter(
  svgXml: string,
  footerText: string,
): string {
  const safe = escapeXmlText(footerText);
  const footerNode =
    `<text x="50%" y="98%" text-anchor="middle" font-size="28" fill="#5b6d82" data-musescore-copyright="7">${safe}</text>`;
  if (svgXml.includes('data-musescore-copyright="7"')) return svgXml;
  const idx = svgXml.lastIndexOf("</svg>");
  if (idx < 0) return svgXml;
  return `${svgXml.slice(0, idx)}${footerNode}\n${svgXml.slice(idx)}`;
}

// ---------------------------------------------------------------------------
// XML Scanner & Microtone / Repeat Helpers (ported from Coptic Hymns)
// ---------------------------------------------------------------------------

function isXmlNameTerminator(ch: string): boolean {
  return ch === ">" || ch === "/" || ch === " " || ch === "\t" || ch === "\r" || ch === "\n";
}

function findTagOpenEndRespectingQuotes(xml: string, startPos: number): number {
  let quote: string | null = null;
  for (let i = startPos; i < xml.length; i++) {
    const ch = xml[i];
    if (quote !== null) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
}

function extractFirstXmlTagBlock(
  xml: string,
  tagName: string,
  fromIndex = 0,
): { startIndex: number; attrs: string; body: string; nextIndex: number } | null {
  const openToken = `<${tagName}`;
  const closeToken = `</${tagName}`;
  let searchPos = fromIndex;

  while (searchPos < xml.length) {
    const lt = xml.indexOf("<", searchPos);
    if (lt < 0) return null;
    if (xml.startsWith("<!--", lt)) {
      const end = xml.indexOf("-->", lt + 4);
      if (end < 0) return null;
      searchPos = end + 3;
      continue;
    }
    if (xml.startsWith("<![CDATA[", lt)) {
      const end = xml.indexOf("]]>", lt + 9);
      if (end < 0) return null;
      searchPos = end + 3;
      continue;
    }
    if (!xml.startsWith(openToken, lt)) {
      searchPos = lt + 1;
      continue;
    }
    const afterName = lt + openToken.length;
    if (!isXmlNameTerminator(xml[afterName] ?? "")) {
      searchPos = afterName;
      continue;
    }
    const openEnd = findTagOpenEndRespectingQuotes(xml, afterName);
    if (openEnd < 0) return null;
    const rawAttrs = xml.slice(afterName, openEnd);
    const trimmedRight = rawAttrs.trimEnd();
    if (trimmedRight.endsWith("/")) {
      return {
        startIndex: lt,
        attrs: trimmedRight.slice(0, -1),
        body: "",
        nextIndex: openEnd + 1,
      };
    }

    const bodyStart = openEnd + 1;
    let depth = 1;
    let scan = bodyStart;
    while (scan < xml.length && depth > 0) {
      const nextLt = xml.indexOf("<", scan);
      if (nextLt < 0) return null;
      if (xml.startsWith("<!--", nextLt)) {
        const end = xml.indexOf("-->", nextLt + 4);
        if (end < 0) return null;
        scan = end + 3;
        continue;
      }
      if (xml.startsWith("<![CDATA[", nextLt)) {
        const end = xml.indexOf("]]>", nextLt + 9);
        if (end < 0) return null;
        scan = end + 3;
        continue;
      }
      if (xml.startsWith(closeToken, nextLt)) {
        const afterClose = nextLt + closeToken.length;
        const cCh = xml[afterClose] ?? "";
        if (cCh === ">" || /\s/.test(cCh)) {
          const closeEnd = xml.indexOf(">", afterClose);
          if (closeEnd < 0) return null;
          depth--;
          if (depth === 0) {
            return {
              startIndex: lt,
              attrs: rawAttrs,
              body: xml.slice(bodyStart, nextLt),
              nextIndex: closeEnd + 1,
            };
          }
          scan = closeEnd + 1;
          continue;
        }
      }
      if (xml.startsWith(openToken, nextLt)) {
        const afterOpen = nextLt + openToken.length;
        if (isXmlNameTerminator(xml[afterOpen] ?? "")) {
          const nestedEnd = findTagOpenEndRespectingQuotes(xml, afterOpen);
          if (nestedEnd < 0) return null;
          if (!xml.slice(afterOpen, nestedEnd).trimEnd().endsWith("/")) depth++;
          scan = nestedEnd + 1;
          continue;
        }
      }
      scan = nextLt + 1;
    }
    return null;
  }
  return null;
}

function attrOf(attrs: string, name: string): string | null {
  const target = name.toLowerCase();
  let i = 0;
  const len = attrs.length;
  while (i < len) {
    while (i < len && /\s/.test(attrs[i])) i++;
    if (i >= len) break;
    const keyStart = i;
    while (i < len && attrs[i] !== "=" && !/\s/.test(attrs[i])) i++;
    const key = attrs.slice(keyStart, i).toLowerCase();
    while (i < len && /\s/.test(attrs[i])) i++;
    if (i >= len || attrs[i] !== "=") {
      if (keyStart === i) i++;
      continue;
    }
    i++;
    while (i < len && /\s/.test(attrs[i])) i++;
    if (i >= len) break;
    const quote = attrs[i];
    if (quote === '"' || quote === "'") {
      const valStart = ++i;
      const valEnd = attrs.indexOf(quote, valStart);
      if (valEnd < 0) break;
      i = valEnd + 1;
      if (key === target) return attrs.slice(valStart, valEnd);
    } else {
      const valStart = i;
      while (i < len && !/\s/.test(attrs[i])) i++;
      if (key === target) return attrs.slice(valStart, i);
    }
  }
  return null;
}

function parseStrictFiniteNumber(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 24 || !STRICT_NUMBER_RE.test(trimmed)) {
    return null;
  }
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : null;
}

export function parsePosXml(xml: string, durationMs = 0): ScoreTimelineRect[] {
  if (!xml.trim()) return [];
  const elements = new Map<
    number,
    { id: number; pageIndex: number; x: number; y: number; width: number; height: number }
  >();
  for (const m of xml.matchAll(/<element\b([^>]*)\/?>/gi)) {
    if (elements.size >= MAX_SCORE_TIMELINE_RECTS) break;
    const attrs = m[1] ?? "";
    const id = Number(attrOf(attrs, "id"));
    const x = Number(attrOf(attrs, "x"));
    const y = Number(attrOf(attrs, "y"));
    const sx = Number(attrOf(attrs, "sx"));
    const sy = Number(attrOf(attrs, "sy"));
    const page = Number(attrOf(attrs, "page") ?? "0");
    if (
      Number.isFinite(id) &&
      Number.isFinite(x) &&
      Number.isFinite(y) &&
      Number.isFinite(sx) &&
      Number.isFinite(sy)
    ) {
      elements.set(id, {
        id,
        pageIndex: Number.isFinite(page) ? Math.max(0, Math.trunc(page)) : 0,
        x: x / MPOS_SCALE,
        y: y / MPOS_SCALE,
        width: sx / MPOS_SCALE,
        height: sy / MPOS_SCALE,
      });
    }
  }

  const events: Array<{ elid: number; position: number }> = [];
  for (const m of xml.matchAll(/<event\b([^>]*)\/?>/gi)) {
    if (events.length >= MAX_SCORE_TIMELINE_RECTS) break;
    const attrs = m[1] ?? "";
    const elid = Number(attrOf(attrs, "elid"));
    const pos = Number(attrOf(attrs, "position"));
    if (Number.isFinite(elid) && Number.isFinite(pos) && elements.has(elid)) {
      events.push({ elid, position: Math.max(0, Math.round(pos)) });
    }
  }
  events.sort((a, b) => a.position - b.position);

  const nextDistinctPos = new Array<number>(events.length);
  let nextHigher = -1;
  for (let i = events.length - 1; i >= 0; i--) {
    if (i + 1 < events.length && events[i + 1].position > events[i].position) {
      nextHigher = events[i + 1].position;
    }
    const fallbackEnd = Math.min(
      MAX_SCORE_DURATION_MS,
      Math.max(durationMs, events[i].position + 250),
    );
    nextDistinctPos[i] = nextHigher > events[i].position ? nextHigher : fallbackEnd;
  }

  const out: ScoreTimelineRect[] = [];
  for (let i = 0; i < events.length; i++) {
    const cur = events[i];
    const el = elements.get(cur.elid)!;
    out.push({
      id: el.id,
      pageIndex: el.pageIndex,
      x: el.x,
      y: el.y,
      width: el.width > 0 ? el.width : 40,
      height: el.height > 0 ? el.height : 60,
      startMs: cur.position,
      endMs: Math.max(cur.position + 1, nextDistinctPos[i]),
    });
  }
  return out;
}

export function mapTuningCentsToMidiAccidental(cents: number): string | null {
  if (!Number.isFinite(cents)) return null;
  const abs = Math.abs(cents);
  if ((abs >= 97 && abs <= 103) || (abs >= 197 && abs <= 203)) return null;
  if (cents <= -217 && cents >= -270) return "accidentalFiveQuarterTonesFlatArrowDown";
  if (cents < -175 && cents > -197) return "accidentalWyschnegradsky11TwelfthsFlat";
  if (cents <= -158 && cents >= -175) return "accidentalWyschnegradsky10TwelfthsFlat";
  if (cents < -141 && cents > -158) return "accidentalThreeQuarterTonesFlatZimmermann";
  if (cents <= -125 && cents >= -141) return "accidentalWyschnegradsky8TwelfthsFlat";
  if (cents < -103 && cents > -125) return "accidentalWyschnegradsky7TwelfthsFlat";
  if (cents <= -86 && cents > -97) return "accidentalBuyukMucennebFlat";
  if (cents < -75 && cents > -86) return "accidentalWyschnegradsky5TwelfthsFlat";
  if (cents <= -58 && cents >= -75) return "accidentalKoron";
  if (cents < -47 && cents > -58) return "accidentalQuarterToneFlatStein";
  if (cents <= -39 && cents >= -47) return "accidentalBakiyeFlat";
  if (cents < -27 && cents > -39) return "accidentalWyschnegradsky2TwelfthsFlat";
  if (cents <= -20 && cents >= -27) return "accidental1CommaFlat";
  if (cents <= -10 && cents > -20) return "accidentalWyschnegradsky1TwelfthsFlat";
  if (cents >= 10 && cents < 20) return "accidentalWyschnegradsky1TwelfthsSharp";
  if (cents >= 20 && cents <= 27) return "accidental1CommaSharp";
  if (cents > 27 && cents <= 39) return "accidentalSori";
  if (cents > 39 && cents <= 47) return "accidental2CommaSharp";
  if (cents > 47 && cents < 54) return "accidentalQuarterToneSharpStein";
  if (cents >= 54 && cents < 62) return "accidentalKucukMucennebSharp";
  if (cents >= 62 && cents <= 74) return "accidental3CommaSharp";
  if (cents > 74 && cents <= 86) return "accidentalWyschnegradsky5TwelfthsSharp";
  if (cents > 86 && cents < 97) return "accidentalBuyukMucennebSharp";
  if (cents > 103 && cents <= 114) return "accidental5CommaSharp";
  if (cents > 114 && cents <= 125) return "accidentalWyschnegradsky7TwelfthsSharp";
  if (cents > 125 && cents <= 141) return "accidentalWyschnegradsky8TwelfthsSharp";
  if (cents > 141 && cents < 158) return "accidentalThreeQuarterTonesSharpStein";
  if (cents >= 158 && cents <= 175) return "accidentalWyschnegradsky10TwelfthsSharp";
  if (cents > 175 && cents < 197) return "accidentalWyschnegradsky11TwelfthsSharp";
  if (cents >= 217 && cents <= 270) return "accidentalFiveQuarterTonesSharpArrowUp";
  return null;
}

function mapKeySymToMicrotoneCents(sym: string): number | null {
  const s = sym.trim().toLowerCase();
  if (!s) return null;
  const exact = Object.hasOwn(MS4_ACCIDENTAL_MICROTONE_CENTS, s)
    ? MS4_ACCIDENTAL_MICROTONE_CENTS[s]
    : undefined;
  if (typeof exact === "number" && Number.isFinite(exact)) {
    return Math.sign(exact) * Math.round(Math.abs(exact));
  }
  if (/threequartertones?flat/.test(s) || (s.includes("oneandahalf") && s.includes("flat"))) {
    return -150;
  }
  if (/threequartertones?sharp/.test(s) || (s.includes("oneandahalf") && s.includes("sharp"))) {
    return 150;
  }
  if (s.includes("koron")) return -67;
  if (s.includes("sori")) return 33;
  if (s.includes("buyukmucennebflat")) return -89;
  if (s.includes("buyukmucennebsharp")) return 89;
  if (s.includes("bakiyeflat") || s.includes("slashflat")) return -44;
  if (s.includes("kucukmucennebsharp")) return 56;
  if (
    s.includes("quartertoneflat") ||
    s.includes("halfflat") ||
    s.includes("mirroredflat") ||
    s.includes("kucukmucennebflat")
  ) {
    return -50;
  }
  if (
    s.includes("quartertonesharp") ||
    s.includes("halfsharp") ||
    s.includes("bakiyesharp")
  ) {
    return 50;
  }
  return null;
}

function resolveZeroCentAccidentalResidualCents(noteBody: string): number | null {
  const accBlock = extractFirstXmlTagBlock(noteBody, "Accidental", 0);
  if (!accBlock) return null;
  const subBlock = extractFirstXmlTagBlock(accBlock.body, "subtype", 0);
  const symLower = subBlock?.body.trim().toLowerCase() ?? "";
  if (!symLower || !MS4_ZERO_CENT_ACCIDENTALS.has(symLower)) return null;
  const tableCents = MS4_ACCIDENTAL_MICROTONE_CENTS[symLower];
  if (tableCents === undefined || Math.abs(tableCents) < 0.01) return null;
  let alterSemis = 0;
  const tpcBlock = extractFirstXmlTagBlock(noteBody, "tpc", 0);
  const parsedTpc = tpcBlock ? parseStrictFiniteNumber(tpcBlock.body) : null;
  if (parsedTpc !== null && Number.isInteger(parsedTpc) && parsedTpc >= -1 && parsedTpc <= 33) {
    alterSemis = Math.floor((parsedTpc + 1) / 7) - 2;
  }
  const residual = tableCents - alterSemis * 100;
  if (!Number.isFinite(residual) || Math.abs(residual) < 0.01) return null;
  return Math.max(-270, Math.min(270, Number(residual.toFixed(2))));
}

function resolveNativeAccidentalNetCents(noteBody: string): number {
  const accBlock = extractFirstXmlTagBlock(noteBody, "Accidental", 0);
  if (!accBlock) return 0;
  const subBlock = extractFirstXmlTagBlock(accBlock.body, "subtype", 0);
  const symLower = subBlock?.body.trim().toLowerCase() ?? "";
  if (
    !symLower ||
    MS4_ZERO_CENT_ACCIDENTALS.has(symLower) ||
    !Object.hasOwn(MS4_ACCIDENTAL_MICROTONE_CENTS, symLower)
  ) {
    return 0;
  }
  const tableCents = MS4_ACCIDENTAL_MICROTONE_CENTS[symLower];
  if (typeof tableCents !== "number" || !Number.isFinite(tableCents)) return 0;
  let alterSemis = 0;
  const tpcBlock = extractFirstXmlTagBlock(noteBody, "tpc", 0);
  const parsedTpc = tpcBlock ? parseStrictFiniteNumber(tpcBlock.body) : null;
  if (parsedTpc !== null && Number.isInteger(parsedTpc) && parsedTpc >= -1 && parsedTpc <= 33) {
    alterSemis = Math.floor((parsedTpc + 1) / 7) - 2;
  }
  const net = tableCents - alterSemis * 100;
  return Number.isFinite(net) ? net : 0;
}

function stripTuningTags(noteBody: string): string {
  let tCursor = 0;
  const cleanPieces: string[] = [];
  while (tCursor < noteBody.length) {
    const tb = extractFirstXmlTagBlock(noteBody, "tuning", tCursor);
    if (!tb) {
      cleanPieces.push(noteBody.slice(tCursor));
      break;
    }
    cleanPieces.push(noteBody.slice(tCursor, tb.startIndex));
    tCursor = tb.nextIndex;
  }
  return cleanPieces.join("");
}

function durationTypeWholeFraction(raw: string): number {
  switch (raw.trim().toLowerCase()) {
    case "long": return 4;
    case "breve": return 2;
    case "whole": return 1;
    case "half": return 0.5;
    case "quarter": return 0.25;
    case "eighth": return 0.125;
    case "16th": return 1 / 16;
    case "32nd": return 1 / 32;
    case "64th": return 1 / 64;
    case "128th": return 1 / 128;
    case "256th": return 1 / 256;
    case "512th": return 1 / 512;
    case "1024th": return 1 / 1024;
    default: return 0;
  }
}

function parseFractionValue(raw: string): number {
  if (raw.length > 64) return 0;
  const m = /^([+-]?\d+)\s*\/\s*(\d+)$/.exec(raw.trim());
  if (!m) return 0;
  const num = Number(m[1]);
  const den = Number(m[2]);
  if (!Number.isFinite(num) || !Number.isFinite(den) || den <= 0) return 0;
  const val = num / den;
  return Number.isFinite(val) ? val : 0;
}

function resolveDiatonicPitchClassFromNote(
  noteBody: string,
  midiNote: number | null,
): number | null {
  const tpcBlock = extractFirstXmlTagBlock(noteBody, "tpc", 0);
  const parsedTpc = tpcBlock ? parseStrictFiniteNumber(tpcBlock.body) : null;
  if (parsedTpc !== null && Number.isInteger(parsedTpc) && parsedTpc >= -1 && parsedTpc <= 33) {
    const circleIdx = ((parsedTpc - 14) % 7 + 7) % 7;
    return TPC_CIRCLE_PITCH_CLASSES[circleIdx] ?? null;
  }
  return midiNote !== null ? ((midiNote % 12) + 12) % 12 : null;
}

function clefTopLineDiatonicIndex(clefType: string): number {
  const c = clefType.trim().toUpperCase();
  if (c === "F3") return 3;
  if (c === "F5") return 0;
  if (c.startsWith("F")) return 5;
  if (c === "C3" || c === "ALTO") return 4;
  if (c === "C4" || c === "TENOR") return 2;
  if (c === "C1") return 0;
  if (c === "C2") return 6;
  return 3;
}

function parseKeySymYOffset(keySymBody: string): number | null {
  if (keySymBody.length > MAX_KEY_SYM_BODY_CHARS) return null;
  const posBlock = extractFirstXmlTagBlock(keySymBody, "pos", 0);
  if (!posBlock) return null;
  const yAttr = attrOf(posBlock.attrs, "y");
  if (yAttr !== null) {
    const y = parseStrictFiniteNumber(yAttr);
    return y !== null && Math.abs(y) <= 50 ? y : null;
  }
  const bodyTrim = posBlock.body.trim();
  if (!bodyTrim) return 0;
  const parts = bodyTrim.split(/[,\s]+/);
  const yStr = parts.length >= 2 ? parts[1] : parts[0];
  const y = parseStrictFiniteNumber(yStr);
  return y !== null && Math.abs(y) <= 50 ? y : null;
}

function findNextClefOrKeySig(
  measureBody: string,
  fromIndex: number,
): { kind: "Clef" | "KeySig"; body: string; nextIndex: number } | null {
  const nextClef = extractFirstXmlTagBlock(measureBody, "Clef", fromIndex);
  const nextKeySig = extractFirstXmlTagBlock(measureBody, "KeySig", fromIndex);
  if (!nextClef && !nextKeySig) return null;
  if (nextClef && !nextKeySig) {
    return { kind: "Clef", body: nextClef.body, nextIndex: nextClef.nextIndex };
  }
  if (!nextClef && nextKeySig) {
    return { kind: "KeySig", body: nextKeySig.body, nextIndex: nextKeySig.nextIndex };
  }
  if (nextClef!.startIndex <= nextKeySig!.startIndex) {
    return { kind: "Clef", body: nextClef!.body, nextIndex: nextClef!.nextIndex };
  }
  return { kind: "KeySig", body: nextKeySig!.body, nextIndex: nextKeySig!.nextIndex };
}

/**
 * Expands simple 1-bar `<MeasureRepeat>` / `<RepeatMeasure>` bars to the
 * preceding written measure so MIDI export doesn't repeat the wrong volta.
 */
export function expandMeasureRepeatsInMscx(mscxXml: string): string {
  if (!mscxXml.includes("<MeasureRepeat") && !mscxXml.includes("<RepeatMeasure")) {
    return mscxXml;
  }
  const outParts: string[] = [];
  let staffCursor = 0;
  let changedAny = false;
  while (staffCursor < mscxXml.length) {
    const staff = extractFirstXmlTagBlock(mscxXml, "Staff", staffCursor);
    if (!staff) break;
    outParts.push(mscxXml.slice(staffCursor, staff.startIndex));
    staffCursor = staff.nextIndex;
    if (
      extractFirstXmlTagBlock(staff.body, "Measure", 0) === null ||
      (!staff.body.includes("<MeasureRepeat") && !staff.body.includes("<RepeatMeasure"))
    ) {
      outParts.push(mscxXml.slice(staff.startIndex, staff.nextIndex));
      continue;
    }
    const staffParts: string[] = [];
    let mCursor = 0;
    let prevVoiceBodies: string[] = [];
    let staffChanged = false;
    while (mCursor < staff.body.length) {
      const mBlock = extractFirstXmlTagBlock(staff.body, "Measure", mCursor);
      if (!mBlock) break;
      staffParts.push(staff.body.slice(mCursor, mBlock.startIndex));
      mCursor = mBlock.nextIndex;
      if (
        prevVoiceBodies.length > 0 &&
        (mBlock.body.includes("<MeasureRepeat") || mBlock.body.includes("<RepeatMeasure"))
      ) {
        const vb = extractFirstXmlTagBlock(mBlock.body, "voice", 0);
        const mr = vb
          ? extractFirstXmlTagBlock(vb.body, "MeasureRepeat", 0) ??
            extractFirstXmlTagBlock(vb.body, "RepeatMeasure", 0)
          : null;
        if (vb && mr) {
          const playable = prevVoiceBodies[0]
            .replace(/<eid>[\s\S]*?<\/eid>/gi, "")
            .replace(/<lyrics>[\s\S]*?<\/lyrics>/gi, "");
          const updatedVoice =
            vb.body.slice(0, mr.startIndex) + playable + vb.body.slice(mr.nextIndex);
          const updatedMeasure =
            mBlock.body.slice(0, vb.startIndex) +
            `<voice${vb.attrs}>${updatedVoice}</voice>` +
            mBlock.body.slice(vb.nextIndex);
          staffParts.push(`<Measure${mBlock.attrs}>${updatedMeasure}</Measure>`);
          staffChanged = true;
          continue;
        }
      }
      const curVoices: string[] = [];
      let vScan = 0;
      while (vScan < mBlock.body.length && curVoices.length < 16) {
        const vb = extractFirstXmlTagBlock(mBlock.body, "voice", vScan);
        if (!vb) break;
        vScan = vb.nextIndex;
        curVoices.push(vb.body);
      }
      prevVoiceBodies = curVoices;
      staffParts.push(staff.body.slice(mBlock.startIndex, mBlock.nextIndex));
    }
    if (staffChanged) {
      changedAny = true;
      staffParts.push(staff.body.slice(mCursor));
      outParts.push(`<Staff${staff.attrs}>${staffParts.join("")}</Staff>`);
    } else {
      outParts.push(mscxXml.slice(staff.startIndex, staff.nextIndex));
    }
  }
  if (!changedAny) return mscxXml;
  outParts.push(mscxXml.slice(staffCursor));
  return outParts.join("");
}

/**
 * Rewrites `.mscx` XML for a temporary MIDI-export copy of `.mscz` so notes
 * tuned via `<tuning>` OR carrying a MuseScore 4.7.x `0¢` microtonal accidental
 * (Arabic quarter-tones, HEJI) emit MIDI pitch bends without touching SVG/PDF.
 */
export function rewriteMscxForMicrotonalMidi(rawXml: string): string | null {
  const hasMeasureRepeat =
    rawXml.includes("<MeasureRepeat") || rawXml.includes("<RepeatMeasure");
  if (!hasMeasureRepeat && !rawXml.includes("<tuning") && !rawXml.includes("<Accidental")) {
    return null;
  }
  const workingXml = hasMeasureRepeat ? expandMeasureRepeatsInMscx(rawXml) : rawXml;
  let changed = workingXml !== rawXml;
  const parts: string[] = [];
  let cursor = 0;
  let noteCount = 0;
  while (cursor < workingXml.length && noteCount < MAX_SCORE_TIMELINE_RECTS * 4) {
    const block = extractFirstXmlTagBlock(workingXml, "Note", cursor);
    if (!block) break;
    noteCount++;
    parts.push(workingXml.slice(cursor, block.startIndex));
    const fullNote = workingXml.slice(block.startIndex, block.nextIndex);
    const tuningBlock = extractFirstXmlTagBlock(block.body, "tuning", 0);
    const parsedCents = tuningBlock ? parseStrictFiniteNumber(tuningBlock.body) : null;
    const hasNonZeroTuning = parsedCents !== null && Math.abs(parsedCents) >= 0.01;

    const effectiveCents = hasNonZeroTuning
      ? Math.max(-270, Math.min(270, parsedCents! + resolveNativeAccidentalNetCents(block.body)))
      : resolveZeroCentAccidentalResidualCents(block.body);
    const subtype = effectiveCents !== null
      ? mapTuningCentsToMidiAccidental(effectiveCents)
      : null;
    if (!subtype) {
      parts.push(fullNote);
      cursor = block.nextIndex;
      continue;
    }
    changed = true;
    const replacementAcc = `<Accidental><role>1</role><subtype>${subtype}</subtype></Accidental>`;
    let bodyClean = stripTuningTags(block.body);
    const accBlock = extractFirstXmlTagBlock(bodyClean, "Accidental", 0);
    if (accBlock) {
      bodyClean =
        bodyClean.slice(0, accBlock.startIndex) +
        replacementAcc +
        bodyClean.slice(accBlock.nextIndex);
    } else {
      bodyClean = replacementAcc + bodyClean;
    }
    parts.push(`<Note${block.attrs}>${bodyClean}</Note>`);
    cursor = block.nextIndex;
  }
  if (!changed) return null;
  parts.push(workingXml.slice(cursor));
  const rewritten = parts.join("");
  if (rewritten.length > MAX_MSCZ_TEXT_ENTRY_BYTES * 2) return null;
  return rewritten;
}

export function extractKeySignaturesFromMscx(
  mscxXml: string,
  measures: ScoreTimelineRect[],
): ScoreKeySignature[] {
  if (!mscxXml.trim()) return [];
  let primaryStaff: { attrs: string; body: string; nextIndex: number } | null = null;
  let staffCursor = 0;
  while (staffCursor < mscxXml.length) {
    const candidate = extractFirstXmlTagBlock(mscxXml, "Staff", staffCursor);
    if (!candidate) break;
    staffCursor = candidate.nextIndex;
    if (extractFirstXmlTagBlock(candidate.body, "Measure", 0) !== null) {
      primaryStaff = candidate;
      break;
    }
  }
  if (!primaryStaff) return [];

  let clefTopDiatonic = clefTopLineDiatonicIndex("G");
  let activeFifths = 0;
  let activeMicrotones: Record<string, number> = {};
  let activeMicrotoneSyms: Record<string, string> = {};
  const stateBySourceMeasure: Array<{
    fifths: number;
    microtones: Record<string, number>;
    microtoneSyms: Record<string, string>;
  }> = [];

  let measureIdx = 0;
  let cursor = 0;
  while (cursor < primaryStaff.body.length && measureIdx < MAX_SCORE_TIMELINE_RECTS) {
    const measureBlock = extractFirstXmlTagBlock(primaryStaff.body, "Measure", cursor);
    if (!measureBlock) break;
    cursor = measureBlock.nextIndex;

    let innerCursor = 0;
    let innerSteps = 0;
    while (innerCursor < measureBlock.body.length && innerSteps < 64) {
      const next = findNextClefOrKeySig(measureBlock.body, innerCursor);
      if (!next) break;
      innerCursor = next.nextIndex;
      innerSteps++;
      if (next.kind === "Clef") {
        const concertClef = extractFirstXmlTagBlock(next.body, "concertClefType", 0);
        const transClef = extractFirstXmlTagBlock(next.body, "transposingClefType", 0);
        const rawClef = (concertClef?.body ?? transClef?.body ?? "").trim();
        if (rawClef) clefTopDiatonic = clefTopLineDiatonicIndex(rawClef);
      } else {
        const concertKeyBlock = extractFirstXmlTagBlock(next.body, "concertKey", 0);
        const accBlock = extractFirstXmlTagBlock(next.body, "accidental", 0);
        const rawFifths = concertKeyBlock
          ? Number.parseInt(concertKeyBlock.body.trim(), 10)
          : (accBlock ? Number.parseInt(accBlock.body.trim(), 10) : 0);
        activeFifths = Number.isFinite(rawFifths)
          ? Math.max(-7, Math.min(7, rawFifths))
          : 0;

        const microtones: Record<string, number> = {};
        const microtoneSyms: Record<string, string> = {};
        let symCursor = 0;
        let symCount = 0;
        while (symCursor < next.body.length && symCount < 32) {
          const keySym = extractFirstXmlTagBlock(next.body, "KeySym", symCursor);
          if (!keySym) break;
          symCursor = keySym.nextIndex;
          symCount++;
          if (keySym.body.length > MAX_KEY_SYM_BODY_CHARS) continue;
          const symBlock = extractFirstXmlTagBlock(keySym.body, "sym", 0);
          const symName = symBlock?.body.trim() ?? "";
          const cents = mapKeySymToMicrotoneCents(symName);
          if (cents === null) continue;
          const yOffset = parseKeySymYOffset(keySym.body);
          if (yOffset === null) continue;
          const stepsBelow = Math.round(yOffset * 2);
          const diatonicIdx = ((clefTopDiatonic - stepsBelow) % 7 + 7) % 7;
          const pitchClass = DIATONIC_PITCH_CLASSES[diatonicIdx];
          if (pitchClass !== undefined) {
            microtones[String(pitchClass)] = cents;
            if (SAFE_KEY_SYM_NAME_RE.test(symName)) {
              microtoneSyms[String(pitchClass)] = symName;
            }
          }
        }
        // MuseScore 4 custom microtonal key signatures use `<CustDef>` with `<def degree="0..6"/>`.
        let custCursor = 0;
        let custCount = 0;
        while (custCursor < next.body.length && custCount < 32) {
          const custDef = extractFirstXmlTagBlock(next.body, "CustDef", custCursor);
          if (!custDef) break;
          custCursor = custDef.nextIndex;
          custCount++;
          if (custDef.body.length > MAX_KEY_SYM_BODY_CHARS) continue;
          const symBlock = extractFirstXmlTagBlock(custDef.body, "sym", 0);
          const symName = symBlock?.body.trim() ?? "";
          const cents = mapKeySymToMicrotoneCents(symName);
          if (cents === null) continue;
          const defBlock = extractFirstXmlTagBlock(custDef.body, "def", 0);
          if (!defBlock) continue;
          const rawDegree = attrOf(defBlock.attrs, "degree");
          const parsedDeg = rawDegree !== null ? parseStrictFiniteNumber(rawDegree) : null;
          if (parsedDeg === null || !Number.isInteger(parsedDeg)) continue;
          const diatonicIdx = ((parsedDeg % 7) + 7) % 7;
          const pitchClass = DIATONIC_PITCH_CLASSES[diatonicIdx];
          if (pitchClass !== undefined) {
            microtones[String(pitchClass)] = cents;
            if (SAFE_KEY_SYM_NAME_RE.test(symName)) {
              microtoneSyms[String(pitchClass)] = symName;
            }
          }
        }
        activeMicrotones = microtones;
        activeMicrotoneSyms = microtoneSyms;
      }
    }

    stateBySourceMeasure.push({
      fifths: activeFifths,
      microtones: { ...activeMicrotones },
      microtoneSyms: { ...activeMicrotoneSyms },
    });
    measureIdx++;
  }

  if (stateBySourceMeasure.length === 0) return [];
  const orderedMeasures = [...measures].sort((a, b) => a.startMs - b.startMs);
  if (orderedMeasures.length === 0) {
    const first = stateBySourceMeasure[0];
    return [{
      timeMs: 0,
      fifths: first.fifths,
      microtones: first.microtones,
      ...(Object.keys(first.microtoneSyms).length > 0
        ? { microtoneSyms: first.microtoneSyms }
        : {}),
    }];
  }

  const out: ScoreKeySignature[] = [];
  for (const m of orderedMeasures) {
    if (out.length >= MAX_SCORE_KEY_SIGNATURES) break;
    if (!Number.isInteger(m.id) || m.id < 0 || m.id >= stateBySourceMeasure.length) {
      continue;
    }
    const st = stateBySourceMeasure[m.id];
    const timeMs = Math.max(0, Math.round(m.startMs));
    const prev = out[out.length - 1];
    const sameAsPrev = prev &&
      prev.fifths === st.fifths &&
      JSON.stringify(prev.microtones) === JSON.stringify(st.microtones) &&
      JSON.stringify(prev.microtoneSyms ?? {}) === JSON.stringify(st.microtoneSyms);
    if (!sameAsPrev) {
      out.push({
        timeMs,
        fifths: st.fifths,
        microtones: st.microtones,
        ...(Object.keys(st.microtoneSyms).length > 0
          ? { microtoneSyms: st.microtoneSyms }
          : {}),
      });
    }
  }
  out.sort((a, b) => a.timeMs - b.timeMs);
  return out;
}

export function extractMeasureAccidentalsFromMscx(
  mscxXml: string,
  measures: ScoreTimelineRect[],
): ScoreAccidentalEvent[] {
  if (!mscxXml.trim() || measures.length === 0 || !mscxXml.includes("<Accidental")) return [];
  const sourceXml =
    mscxXml.includes("<MeasureRepeat") || mscxXml.includes("<RepeatMeasure")
      ? expandMeasureRepeatsInMscx(mscxXml)
      : mscxXml;
  let primaryStaff: { attrs: string; body: string; nextIndex: number } | null = null;
  let staffCursor = 0;
  while (staffCursor < sourceXml.length) {
    const candidate = extractFirstXmlTagBlock(sourceXml, "Staff", staffCursor);
    if (!candidate) break;
    staffCursor = candidate.nextIndex;
    if (extractFirstXmlTagBlock(candidate.body, "Measure", 0) !== null) {
      primaryStaff = candidate;
      break;
    }
  }
  if (!primaryStaff) return [];

  interface LocalAcc {
    frac: number;
    pitchClass: number;
    cents: number;
    sym: string;
    midiNote?: number;
  }

  let sigN = 4;
  let sigD = 4;
  const bySourceMeasure: LocalAcc[][] = [];
  let totalLocalRetained = 0;
  let cursor = 0;
  let mIdx = 0;

  while (
    cursor < primaryStaff.body.length &&
    mIdx < MAX_SCORE_TIMELINE_RECTS &&
    totalLocalRetained < MAX_RETAINED_LOCAL_ACCIDENTALS
  ) {
    const measureBlock = extractFirstXmlTagBlock(primaryStaff.body, "Measure", cursor);
    if (!measureBlock) break;
    cursor = measureBlock.nextIndex;

    const timeSig = extractFirstXmlTagBlock(measureBlock.body, "TimeSig", 0);
    if (timeSig) {
      const nB = extractFirstXmlTagBlock(timeSig.body, "sigN", 0);
      const dB = extractFirstXmlTagBlock(timeSig.body, "sigD", 0);
      const nV = nB ? parseStrictFiniteNumber(nB.body) : null;
      const dV = dB ? parseStrictFiniteNumber(dB.body) : null;
      if (nV !== null && nV >= 1 && nV <= 32) sigN = Math.trunc(nV);
      if (dV !== null && dV >= 1 && dV <= 64) sigD = Math.trunc(dV);
    }

    let measureWholeFrac = sigN / sigD;
    const lenAttr = attrOf(measureBlock.attrs, "len");
    if (lenAttr) {
      const parsedLen = parseFractionValue(lenAttr);
      if (parsedLen > 0) measureWholeFrac = parsedLen;
    }
    if (!Number.isFinite(measureWholeFrac) || measureWholeFrac <= 0) {
      measureWholeFrac = 1;
    }

    const voiceBodies: string[] = [];
    let vScan = 0;
    while (vScan < measureBlock.body.length && voiceBodies.length < 16) {
      const vb = extractFirstXmlTagBlock(measureBlock.body, "voice", vScan);
      if (!vb) break;
      vScan = vb.nextIndex;
      voiceBodies.push(vb.body);
    }
    if (voiceBodies.length === 0) voiceBodies.push(measureBlock.body);

    const rawEvents: Array<LocalAcc & { voiceIdx: number }> = [];
    for (let voiceIdx = 0; voiceIdx < voiceBodies.length; voiceIdx++) {
      const body = voiceBodies[voiceIdx];
      if (!body.includes("<Accidental")) continue;
      let posFrac = 0;
      let vCursor = 0;
      let steps = 0;
      while (vCursor < body.length && steps < 4096) {
        const lt = body.indexOf("<", vCursor);
        if (lt < 0) break;
        if (body.startsWith("<!--", lt)) {
          const end = body.indexOf("-->", lt + 4);
          if (end < 0) break;
          vCursor = end + 3;
          continue;
        }
        if (body.startsWith("</", lt)) {
          const end = body.indexOf(">", lt + 2);
          if (end < 0) break;
          vCursor = end + 1;
          continue;
        }
        const openEnd = findTagOpenEndRespectingQuotes(body, lt + 1);
        if (openEnd < 0) break;
        let nameEnd = lt + 1;
        while (nameEnd < openEnd && !isXmlNameTerminator(body[nameEnd])) nameEnd++;
        const tagName = body.slice(lt + 1, nameEnd);
        const lowerTag = tagName.toLowerCase();
        if (lowerTag !== "chord" && lowerTag !== "rest" && lowerTag !== "location") {
          vCursor = openEnd + 1;
          continue;
        }
        const block = extractFirstXmlTagBlock(body, tagName, lt);
        if (!block) break;
        vCursor = block.nextIndex;
        steps++;

        if (lowerTag === "location") {
          const fracB = extractFirstXmlTagBlock(block.body, "fractions", 0);
          if (fracB) {
            const delta = parseFractionValue(fracB.body);
            if (Number.isFinite(delta)) posFrac = Math.max(0, posFrac + delta);
          }
          continue;
        }
        if (lowerTag === "rest") {
          const dtB = extractFirstXmlTagBlock(block.body, "durationType", 0);
          const dtRaw = dtB?.body.trim().toLowerCase() ?? "";
          let stepFrac = dtRaw === "measure"
            ? (extractFirstXmlTagBlock(block.body, "duration", 0)
              ? parseFractionValue(extractFirstXmlTagBlock(block.body, "duration", 0)!.body)
              : measureWholeFrac)
            : durationTypeWholeFraction(dtRaw);
          if (stepFrac > 0) posFrac += stepFrac;
          continue;
        }
        const frac = Math.max(0, Math.min(0.999, posFrac / measureWholeFrac));
        let nCursor = 0;
        let nCount = 0;
        while (nCursor < block.body.length && nCount < 64) {
          const noteBlock = extractFirstXmlTagBlock(block.body, "Note", nCursor);
          if (!noteBlock) break;
          nCursor = noteBlock.nextIndex;
          nCount++;
          const accBlock = extractFirstXmlTagBlock(noteBlock.body, "Accidental", 0);
          if (!accBlock) continue;
          const subBlock = extractFirstXmlTagBlock(accBlock.body, "subtype", 0);
          const symName = subBlock?.body.trim() ?? "";
          if (!symName || !SAFE_KEY_SYM_NAME_RE.test(symName)) continue;
          const symLower = symName.toLowerCase();
          const pitchB = extractFirstXmlTagBlock(noteBlock.body, "pitch", 0);
          const rawPitch = pitchB ? parseStrictFiniteNumber(pitchB.body) : null;
          const midiNote =
            rawPitch !== null && Number.isInteger(rawPitch) && rawPitch >= 0 && rawPitch <= 127
              ? rawPitch
              : null;
          const writtenPc = resolveDiatonicPitchClassFromNote(noteBlock.body, midiNote);
          if (writtenPc === null) continue;
          const rawCents = mapKeySymToMicrotoneCents(symName);
          const isStdCancel = STANDARD_CANCELLATION_ACCIDENTALS.has(symLower);
          if (rawCents === null && !isStdCancel) continue;
          const tuningB = extractFirstXmlTagBlock(noteBlock.body, "tuning", 0);
          const rawTuning = tuningB ? parseStrictFiniteNumber(tuningB.body) : null;
          const hasNonZeroTuning = rawTuning !== null && Math.abs(rawTuning) >= 0.01;
          const cents = hasNonZeroTuning
            ? Math.sign(rawTuning!) * Math.round(Math.abs(rawTuning!))
            : (rawCents !== null ? rawCents : 0);
          rawEvents.push({
            frac,
            voiceIdx,
            pitchClass: writtenPc,
            cents,
            sym: symName,
            ...(midiNote !== null ? { midiNote } : {}),
          });
        }
        if (!GRACE_NOTE_TAG_RE.test(block.body)) {
          const dtB = extractFirstXmlTagBlock(block.body, "durationType", 0);
          let stepFrac = durationTypeWholeFraction(dtB?.body ?? "");
          const dotsB = extractFirstXmlTagBlock(block.body, "dots", 0);
          const dots = dotsB
            ? Math.max(0, Math.min(4, Math.trunc(parseStrictFiniteNumber(dotsB.body) ?? 0)))
            : 0;
          if (dots > 0 && stepFrac > 0) stepFrac *= 2 - 1 / (1 << dots);
          if (stepFrac > 0) posFrac += stepFrac;
        }
      }
    }

    rawEvents.sort((a, b) =>
      Math.abs(a.frac - b.frac) <= 1e-9 ? a.voiceIdx - b.voiceIdx : a.frac - b.frac
    );
    const local: LocalAcc[] = [];
    const lastByPc = new Map<number, { cents: number; sym: string }>();
    for (const ev of rawEvents) {
      const prev = lastByPc.get(ev.pitchClass);
      if (prev && prev.cents === ev.cents && prev.sym === ev.sym) continue;
      lastByPc.set(ev.pitchClass, { cents: ev.cents, sym: ev.sym });
      local.push({
        frac: ev.frac,
        pitchClass: ev.pitchClass,
        cents: ev.cents,
        sym: ev.sym,
        ...(ev.midiNote !== undefined ? { midiNote: ev.midiNote } : {}),
      });
      totalLocalRetained++;
    }
    bySourceMeasure.push(local);
    mIdx++;
  }

  const orderedMeasures = [...measures].sort((a, b) => a.startMs - b.startMs);
  const out: ScoreAccidentalEvent[] = [];
  for (const m of orderedMeasures) {
    if (out.length >= MAX_SCORE_ACCIDENTALS) break;
    if (!Number.isInteger(m.id) || m.id < 0 || m.id >= bySourceMeasure.length) continue;
    const local = bySourceMeasure[m.id];
    if (!local || local.length === 0) continue;
    const mStart = Math.max(0, Math.round(m.startMs));
    const barEndMs = Math.max(mStart + 1, Math.round(m.endMs));
    const spanMs = Math.max(1, barEndMs - mStart);
    for (const ev of local) {
      if (out.length >= MAX_SCORE_ACCIDENTALS) break;
      const startMs = Math.max(mStart, Math.min(barEndMs - 1, Math.round(mStart + ev.frac * spanMs)));
      out.push({
        startMs,
        endMs: barEndMs,
        pitchClass: ev.pitchClass,
        cents: ev.cents,
        sym: ev.sym,
        ...(ev.midiNote !== undefined ? { midiNote: ev.midiNote } : {}),
      });
    }
  }
  out.sort((a, b) => a.startMs - b.startMs || a.pitchClass - b.pitchClass);
  return out;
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
      const scoreFolderId =
        claimed.scoreFolderId && DRIVE_ID_RE.test(claimed.scoreFolderId)
          ? claimed.scoreFolderId
          : null;
      const bundleDriveId = await deps.uploadPrivateDriveFile({
        localPath: rendered.bundlePath,
        name: rendered.bundleName,
        mimeType: "application/gzip",
        accessToken: claimed.accessToken,
        ...(scoreFolderId ? { parentFolderId: scoreFolderId } : {}),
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
          ...(scoreFolderId ? { parentFolderId: scoreFolderId } : {}),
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

  // Always unpack working copy safely to read raw .mscx for keySignatures,
  // accidentals, copyright footer stamping, and microtonal MIDI rewriting.
  const unpackDir = `${input.outDir}/unpacked`;
  await Deno.mkdir(unpackDir, { recursive: true });
  const listing = await execChecked("unzip", ["-Z1", input.msczPath]);
  for (const entry of listing.split("\n").map((l) => l.trim()).filter(Boolean)) {
    if (!isSafeArchivePath(entry)) throw new Error("UNSAFE_ZIP_ENTRY");
  }
  await execChecked("unzip", ["-q", "-o", input.msczPath, "-d", unpackDir]);

  let mscxPath: string | null = null;
  let originalMscxXml = "";
  for await (const entry of Deno.readDir(unpackDir)) {
    if (entry.isFile && entry.name.toLowerCase().endsWith(".mscx")) {
      mscxPath = `${unpackDir}/${entry.name}`;
      originalMscxXml = await Deno.readTextFile(mscxPath);
      break;
    }
  }

  let visualMscz = input.msczPath;
  if (input.copyrightFooter && mscxPath) {
    await Deno.writeTextFile(
      mscxPath,
      injectMscxCopyrightFooter(originalMscxXml, input.copyrightFooter),
    );
    visualMscz = `${input.outDir}/stamped.mscz`;
    await execChecked("zip", ["-q", "-r", visualMscz, "."], unpackDir);
  }

  // Build separate temporary .mscz for MIDI export so `<tuning>`, Arabic
  // quarter-tones, HEJI, and `<MeasureRepeat>` emit exact pitch bends while
  // visual SVG/PDF notation remains 100% untouched.
  let midiMscz = visualMscz;
  const rewrittenMidiXml = mscxPath ? rewriteMscxForMicrotonalMidi(originalMscxXml) : null;
  if (rewrittenMidiXml && mscxPath) {
    const midiUnpackDir = `${input.outDir}/unpacked_midi`;
    await Deno.mkdir(midiUnpackDir, { recursive: true });
    await execChecked("unzip", ["-q", "-o", input.msczPath, "-d", midiUnpackDir]);
    const baseName = mscxPath.split("/").pop()!;
    await Deno.writeTextFile(`${midiUnpackDir}/${baseName}`, rewrittenMidiXml);
    midiMscz = `${input.outDir}/midi_microtonal.mscz`;
    await execChecked("zip", ["-q", "-r", midiMscz, "."], midiUnpackDir);
  }

  const runMscore = (outFile: string, srcMscz: string) =>
    execChecked("xvfb-run", ["-a", mscoreBin, "-f", "-o", outFile, srcMscz]);

  const svgBase = `${input.outDir}/page.svg`;
  const midiPath = `${input.outDir}/score.mid`;
  const mposPath = `${input.outDir}/positions.mpos`;
  const sposPath = `${input.outDir}/positions.spos`;
  const pdfPath = `${input.outDir}/score.pdf`;

  await input.onProgress?.(45, "exporting_svg");
  await runMscore(svgBase, visualMscz);
  await input.onProgress?.(60, "exporting_midi");
  await runMscore(midiPath, midiMscz);
  await input.onProgress?.(70, "exporting_positions");
  await runMscore(mposPath, visualMscz);
  await runMscore(sposPath, visualMscz);
  await input.onProgress?.(80, "exporting_pdf");
  await runMscore(pdfPath, visualMscz);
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

  const mposXml = await Deno.readTextFile(mposPath).catch(() => "");
  const sposXml = await Deno.readTextFile(sposPath).catch(() => "");
  const measures = parsePosXml(mposXml, 0);
  const segments = parsePosXml(sposXml, 0);
  const keySignatures = originalMscxXml
    ? extractKeySignaturesFromMscx(originalMscxXml, measures)
    : [];
  const accidentals = originalMscxXml
    ? extractMeasureAccidentalsFromMscx(originalMscxXml, measures)
    : [];

  const midiBytes = await Deno.readFile(midiPath);
  const bundlePayload = JSON.stringify({
    version: 1,
    copyrightFooter: input.copyrightFooter,
    pages: svgPages,
    midiBase64: bytesToBase64(midiBytes),
    mpos: mposXml,
    spos: sposXml,
    measures,
    segments,
    ...(keySignatures.length > 0 ? { keySignatures } : {}),
    ...(accidentals.length > 0 ? { accidentals } : {}),
  });

  const compressed = await gzipUtf8(bundlePayload);
  console.log(
    `[my-musescore-worker] svg_pages=${svgPages.length} measures=${measures.length} keySigs=${keySignatures.length} accidentals=${accidentals.length} microtonalMidi=${rewrittenMidiXml !== null} bundle_gzip_bytes=${compressed.byteLength}`,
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
      uploadPrivateDriveFile: async ({
        localPath,
        name,
        mimeType,
        accessToken,
        parentFolderId,
      }) => {
        const bytes = await Deno.readFile(localPath);
        const boundary = `mmw_${crypto.randomUUID().replaceAll("-", "")}`;
        const enc = new TextEncoder();
        const metadata: Record<string, unknown> = { name, mimeType };
        if (parentFolderId && DRIVE_ID_RE.test(parentFolderId)) {
          metadata.parents = [parentFolderId];
        }
        const head = enc.encode(
          `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`,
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
