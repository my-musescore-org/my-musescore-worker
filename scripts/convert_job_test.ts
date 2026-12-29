import {
  escapeXmlText,
  formatCopyrightFooter,
  injectMscxCopyrightFooter,
  isSafeArchivePath,
  runConvertJob,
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
