'use server';

import { revalidatePath } from 'next/cache';
import { GBFiles } from 'gbfiles';

/** The form sends the file's ID, because the file itself is already stored. */
export async function addFile(form: FormData) {
  // Looking it up proves the file is real and in your account.
  const { data, error } = await new GBFiles().files.get(String(form.get('file')));
  if (error) throw new Error(error.message);
  // Save data.id in your database, with who added it.
  console.log(`Added ${data.name}`);
  revalidatePath('/');
}

export async function deleteFile(id: string) {
  // Check that this person may delete this file.
  const { error } = await new GBFiles().files.delete(id);
  if (error) throw new Error(error.message);
  revalidatePath('/');
}
