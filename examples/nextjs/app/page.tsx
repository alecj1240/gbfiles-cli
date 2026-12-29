import { connection } from 'next/server';
import { GBFiles } from 'gbfiles';
import { addFile, deleteFile } from './actions';

export default async function Page() {
  await connection();
  // Check who's signed in, and list only their files.
  const { data, error } = await new GBFiles().files.list();

  return (
    <main>
      <h1>Files</h1>

      <form action={addFile}>
        <script src="https://gbfiles.com/upload.js" async />
        <input type="file" name="file" aria-label="Choose a file" data-gbfiles={process.env.NEXT_PUBLIC_GBFILES_KEY} required />
        <button>Add file</button>
      </form>

      {error && <p role="alert">{error.message}</p>}
      {data?.data.length === 0 && <p>No files yet.</p>}

      <ul>
        {data?.data.map((file) => (
          <li key={file.id}>
            <a href={`/files/${file.id}`}>{file.name}</a>
            <span>{size(file.size_bytes)}</span>
            <form action={deleteFile.bind(null, file.id)}>
              <button aria-label={`Delete ${file.name}`}>Delete</button>
            </form>
          </li>
        ))}
      </ul>
    </main>
  );
}

function size(bytes: number) {
  if (bytes < 1000) return `${bytes} bytes`;
  return bytes < 1e6 ? `${Math.round(bytes / 1e3)} KB` : `${(bytes / 1e6).toFixed(1)} MB`;
}
