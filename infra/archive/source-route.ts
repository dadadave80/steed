// This route is included only in the standalone archive build.
export const dynamic = "force-dynamic";

export async function GET() {
  if (process.env.STEED_ARCHIVE_ONLY !== "1") return new Response(null, { status: 404 });
  const source = Bun.file("steed-source.tar.gz");
  if (!(await source.exists())) return new Response(null, { status: 404 });
  return new Response(source.stream(), {
    headers: {
      "Content-Type": "application/gzip",
      "Content-Disposition": 'attachment; filename="steed-source.tar.gz"',
      "Cache-Control": "public, max-age=0, must-revalidate, no-transform",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
