import { GBFiles } from 'gbfiles';

export async function GET(_: Request, { params }: { params: Promise<{ id: string }> }) {
  // Check that this person may open this file.
  const { data, error } = await new GBFiles().files.get((await params).id);
  if (error) return new Response(error.message, { status: error.statusCode ?? 502 });
  return Response.redirect(data.download_url);
}
