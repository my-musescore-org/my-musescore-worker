import {
  bytesToBase64,
  escapeXmlText,
  extractKeySignaturesFromMscx,
  extractMeasureAccidentalsFromMscx,
  formatCopyrightFooter,
  gzipUtf8,
  injectMscxCopyrightFooter,
  isSafeArchivePath,
  parsePosXml,
  rewriteMscxForMicrotonalMidi,
  runConvertJob,
  sanitizeErrorCode,
  sortSvgPageNames,
  stampSvgCopyrightFooter,
  validateProxyBaseUrl,
} from "./convert_job.ts";

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`ASSERTION_FAILED: ${msg}`);
}

Deno.test("escapeXmlText prevents SVG/XML XSS injection", () => {
  const escaped = escapeXmlText('<script>"alert(\'1\')"&</script>');
  assert(!escaped.includes("<script>"), "must escape angle brackets");
  assert(escaped.includes("&lt;script&gt;"), "must emit &lt;script&gt;");
  assert(escaped.includes("&quot;") && escaped.includes("&apos;"), "must escape quotes");
});

Deno.test("isSafeArchivePath rejects traversal and absolute paths", () => {
  assert(isSafeArchivePath("score.mscx"), "simple path valid");
  assert(!isSafeArchivePath("../evil.mscx"), "traversal blocked");
  assert(!isSafeArchivePath("/etc/passwd"), "absolute blocked");
  assert(!isSafeArchivePath("C:\\Windows\\cmd.exe"), "drive path blocked");
});

Deno.test("injectMscxCopyrightFooter adds XML-escaped MuseScore #7 footer", () => {
  const footer = formatCopyrightFooter({
    copyrightEnabled: true,
    copyrightOwnerName: "Joseph & Co <Arr>",
    copyrightYear: 2026,
    copyrightLicense: "original_arrangement",
  });
  assert(footer !== null, "footer generated");
  const patched = injectMscxCopyrightFooter(
    "<museScore><Score><Style><pageWidth>8</pageWidth></Style></Score></museScore>",
    footer!,
  );
  assert(patched.includes("<showFooter>1</showFooter>"), "showFooter set");
  assert(patched.includes("Joseph &amp; Co &lt;Arr&gt;"), "XML escaped");
  assert(!patched.includes("<Arr>"), "raw tag absent");
});

Deno.test("stampSvgCopyrightFooter embeds escaped copyright footer once", () => {
  const svg = '<svg viewBox="0 0 100 100"><path d="M0 0"/></svg>';
  const once = stampSvgCopyrightFooter(svg, "© <Owner> — 2026");
  const twice = stampSvgCopyrightFooter(once, "© <Owner> — 2026");
  assert(once.includes("&lt;Owner&gt;"), "escaped footer present");
  assert(once === twice, "idempotent stamping");
});

Deno.test("validateProxyBaseUrl enforces HTTPS outside loopback", () => {
  assert(
    validateProxyBaseUrl("https://proxy.my-musescore-1.workers.dev/path") ===
      "https://proxy.my-musescore-1.workers.dev",
    "HTTPS origin normalized",
  );
  let threw = false;
  try {
    validateProxyBaseUrl("http://evil.example.com");
  } catch {
    threw = true;
  }
  assert(threw, "HTTP rejected in production");
});

Deno.test("runConvertJob masks token, uploads privately, and reports ready", async () => {
  let masked = "";
  let completedPayload: Record<string, unknown> | null = null;
  const jobId = "22222222-2222-4222-8222-222222222222";

  await runConvertJob(
    { jobId, githubRunId: "12345" },
    {
      maskSecret: (s) => {
        masked = s;
      },
      claimJob: async () => ({
        jobId,
        scoreId: "11111111-1111-4111-8111-111111111111",
        msczDriveId: "DriveMsczId_1234567890",
        customFontDriveIds: [],
        copyrightEnabled: true,
        copyrightOwnerName: "Joseph Khirey",
        copyrightYear: 2026,
        copyrightLicense: "original_work",
        accessToken: "secret-drive-tok",
      }),
      downloadDriveFile: async () => {},
      renderScore: async () => ({
        bundlePath: "/tmp/bundle.json.gz",
        bundleName: "bundle.json.gz",
        pdfPath: "/tmp/score.pdf",
        pdfName: "score.pdf",
      }),
      uploadPrivateDriveFile: async ({ name }) =>
        name.endsWith(".pdf")
          ? "DrivePdfId_1234567890"
          : "DriveBundleId_1234567890",
      reportComplete: async (p) => {
        completedPayload = p;
      },
    },
  );

  assert(masked === "secret-drive-tok", "token masked");
  assert(completedPayload !== null && completedPayload["success"] === true, "reported ready");
  assert(completedPayload!["bundle_drive_id"] === "DriveBundleId_1234567890", "bundle id");
  assert(completedPayload!["pdf_drive_id"] === "DrivePdfId_1234567890", "pdf id");
});

Deno.test("gzipUtf8 compresses >2 MB payload without CompressionStream deadlock", async () => {
  const chunk = '<svg viewBox="0 0 100 100"><path d="M0 0 L10 10 L20 0 Z"/></svg>\n';
  const payload = chunk.repeat(35000); // ~2.27 MB
  const compressed = await gzipUtf8(payload);
  assert(compressed.length > 2, "gzip output non-empty");
  assert(compressed[0] === 0x1f && compressed[1] === 0x8b, "gzip magic bytes");
  assert(compressed.length < payload.length, "payload compressed");

  const decompressedStream = new Blob([new Uint8Array(compressed)])
    .stream()
    .pipeThrough(new DecompressionStream("gzip"));
  const restored = await new Response(decompressedStream).text();
  assert(restored === payload, "round-trip equality");
});

Deno.test("sortSvgPageNames orders multi-digit SVG page filenames naturally", () => {
  const sorted = sortSvgPageNames([
    "page-10.svg",
    "page-2.svg",
    "page-1.svg",
    "page-11.svg",
  ]);
  assert(
    sorted.join(",") === "page-1.svg,page-2.svg,page-10.svg,page-11.svg",
    `unexpected order: ${sorted.join(",")}`,
  );
});

Deno.test("bytesToBase64 encodes binary payloads cleanly", () => {
  const raw = new Uint8Array(20480);
  for (let i = 0; i < raw.length; i++) raw[i] = i & 0xff;
  const b64 = bytesToBase64(raw);
  const bin = atob(b64);
  assert(bin.length === raw.length, "decoded length matches");
  for (let i = 0; i < raw.length; i++) {
    if (bin.charCodeAt(i) !== raw[i]) {
      throw new Error(`ASSERTION_FAILED: byte mismatch at ${i}`);
    }
  }
});

Deno.test("sanitizeErrorCode maps SVG_EXPORT_EMPTY", () => {
  assert(
    sanitizeErrorCode(new Error("SVG_EXPORT_EMPTY")) === "SVG_EXPORT_EMPTY",
    "maps SVG_EXPORT_EMPTY",
  );
});

Deno.test("runConvertJob emits ascending progress stages and survives transient progress failure", async () => {
  const seen: Array<{ percent: number; stage: string }> = [];
  let completed = false;
  const jobId = "33333333-3333-4333-8333-333333333333";

  await runConvertJob(
    { jobId, githubRunId: "555" },
    {
      claimJob: async () => ({
        jobId,
        scoreId: "11111111-1111-4111-8111-111111111111",
        msczDriveId: "DriveMsczId_1234567890",
        customFontDriveIds: [],
        copyrightEnabled: false,
        copyrightOwnerName: null,
        copyrightYear: null,
        copyrightLicense: null,
        accessToken: "tok",
      }),
      downloadDriveFile: async () => {},
      renderScore: async ({ onProgress }) => {
        await onProgress?.(35, "preparing");
        await onProgress?.(45, "exporting_svg");
        await onProgress?.(88, "packaging");
        return {
          bundlePath: "/tmp/bundle.json.gz",
          bundleName: "bundle.json.gz",
          pdfPath: null,
          pdfName: "score.pdf",
        };
      },
      uploadPrivateDriveFile: async () => "DriveBundleId_1234567890",
      reportProgress: async (p) => {
        seen.push({ percent: p.percent, stage: p.stage });
        if (p.stage === "exporting_svg") {
          throw new Error("TRANSIENT_NETWORK_ERR");
        }
      },
      reportComplete: async () => {
        completed = true;
      },
    },
  );

  assert(completed, "conversion completed despite progress error");
  assert(
    seen.map((s) => s.stage).join(",") ===
      "downloading,preparing,exporting_svg,packaging,uploading",
    `unexpected stages: ${seen.map((s) => s.stage).join(",")}`,
  );
  for (let i = 1; i < seen.length; i++) {
    assert(seen[i].percent > seen[i - 1].percent, "percentages strictly ascending");
  }
});

Deno.test("parsePosXml divides coordinates by MPOS_SCALE=12 and computes nextDistinctPos", () => {
  const xml = `
    <score>
      <elements>
        <element id="0" x="1200" y="2400" sx="600" sy="360" page="0"/>
        <element id="1" x="1800" y="2400" sx="600" sy="360" page="0"/>
      </elements>
      <events>
        <event elid="0" position="0"/>
        <event elid="0" position="0"/>
        <event elid="1" position="2000"/>
      </events>
    </score>
  `;
  const rects = parsePosXml(xml, 4000);
  assert(rects.length === 3, "3 rects parsed");
  assert(Math.abs(rects[0].x - 100) < 0.01, "x divided by 12");
  assert(Math.abs(rects[0].y - 200) < 0.01, "y divided by 12");
  assert(rects[0].endMs === 2000 && rects[1].endMs === 2000, "simultaneous events share endMs");
  assert(rects[2].endMs === 4000, "last event spans to durationMs");
});

Deno.test("rewriteMscxForMicrotonalMidi converts Arabic 0c accidental and tuning tags", () => {
  const mscx = `
    <museScore><Score><Staff id="1"><Measure><voice>
      <Chord><Note><pitch>64</pitch><tpc>18</tpc><Accidental><subtype>accidentalQuarterToneFlatArabic</subtype></Accidental></Note></Chord>
      <Chord><Note><pitch>62</pitch><tpc>16</tpc><tuning>-44</tuning></Note></Chord>
    </voice></Measure></Staff></Score></museScore>
  `;
  const rewritten = rewriteMscxForMicrotonalMidi(mscx);
  assert(rewritten !== null, "mscx rewritten");
  assert(rewritten!.includes("accidentalQuarterToneFlatStein"), "Arabic half-flat mapped to Stein");
  assert(rewritten!.includes("accidentalBakiyeFlat"), "-44 tuning mapped to BakiyeFlat");
  assert(!rewritten!.includes("<tuning>-44</tuning>"), "tuning tag stripped");
});

Deno.test("extractKeySignaturesFromMscx parses MS4 CustDef and KeySym microtones", () => {
  const mscx = `
    <museScore><Score><Staff id="1"><Measure>
      <voice>
        <Clef><concertClefType>G</concertClefType></Clef>
        <KeySig>
          <concertKey>0</concertKey>
          <CustDef><def degree="2"/><sym>accidentalQuarterToneFlatArabic</sym></CustDef>
        </KeySig>
      </voice>
    </Measure></Staff></Score></museScore>
  `;
  const ks = extractKeySignaturesFromMscx(mscx, [
    { id: 0, pageIndex: 0, x: 0, y: 0, width: 100, height: 100, startMs: 0, endMs: 2000 },
  ]);
  assert(ks.length === 1, "1 key sig extracted");
  assert(ks[0].microtones["4"] === -50, "E (degree 2) mapped to -50 cents");
  assert(ks[0].microtoneSyms?.["4"] === "accidentalQuarterToneFlatArabic", "sym preserved");
});

Deno.test("extractMeasureAccidentalsFromMscx captures temporary accidentals and skips grace duration", () => {
  const mscx = `
    <museScore><Score><Staff id="1"><Measure>
      <voice>
        <TimeSig><sigN>4</sigN><sigD>4</sigD></TimeSig>
        <Chord><durationType>eighth</durationType><acciaccatura/><Note><pitch>64</pitch><tpc>18</tpc></Note></Chord>
        <Chord><durationType>quarter</durationType><Note><pitch>64</pitch><tpc>18</tpc></Note></Chord>
        <Chord><durationType>quarter</durationType><Note><pitch>71</pitch><tpc>19</tpc><Accidental><subtype>accidentalBakiyeFlat</subtype></Accidental></Note></Chord>
      </voice>
    </Measure></Staff></Score></museScore>
  `;
  const accs = extractMeasureAccidentalsFromMscx(mscx, [
    { id: 0, pageIndex: 0, x: 0, y: 0, width: 100, height: 100, startMs: 0, endMs: 4000 },
  ]);
  assert(accs.length === 1, "1 accidental extracted");
  assert(accs[0].pitchClass === 11 && accs[0].cents === -44, "B bakiyeFlat at -44c");
  assert(accs[0].startMs === 1000, "grace note did not shift beat position");
});

Deno.test("runConvertJob forwards scoreFolderId as parentFolderId for bundle and pdf uploads", async () => {
  const parents: Record<string, string | null | undefined> = {};
  const jobId = "44444444-4444-4444-8444-444444444444";
  await runConvertJob(
    { jobId, githubRunId: "777" },
    {
      claimJob: async () => ({
        jobId,
        scoreId: "11111111-1111-4111-8111-111111111111",
        msczDriveId: "DriveMsczId_1234567890",
        scoreFolderId: "ScoreFolderId_123456",
        customFontDriveIds: [],
        copyrightEnabled: false,
        copyrightOwnerName: null,
        copyrightYear: null,
        copyrightLicense: null,
        accessToken: "tok",
      }),
      downloadDriveFile: async () => {},
      renderScore: async () => ({
        bundlePath: "/tmp/bundle.json.gz",
        bundleName: "bundle.json.gz",
        pdfPath: "/tmp/score.pdf",
        pdfName: "score.pdf",
      }),
      uploadPrivateDriveFile: async ({ name, parentFolderId }) => {
        parents[name] = parentFolderId;
        return name.endsWith(".pdf") ? "DrivePdfId_1234567890" : "DriveBundleId_1234567890";
      },
      reportComplete: async () => {},
    },
  );
  assert(parents["bundle.json.gz"] === "ScoreFolderId_123456", "bundle uploaded to score folder");
  assert(parents["score.pdf"] === "ScoreFolderId_123456", "pdf uploaded to score folder");
});
