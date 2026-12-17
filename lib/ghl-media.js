// Uploads into a business's own GHL Media Library (Sites > Media), so photos
// live in their account next to the rest of their files instead of on this
// app's server. Needs the medias.write scope on their Private Integration Token.
import { ghlMultipartRequest } from './ghl.js';

// Returns { fileId, url }. url is GHL's public storage link for the file.
export async function uploadToMediaLibrary({ buffer, contentType, fileName, token }) {
  const formData = new FormData();
  formData.append('file', new Blob([buffer], { type: contentType }), fileName);
  formData.append('name', fileName);

  const result = await ghlMultipartRequest('/medias/upload-file', { formData, token });
  if (!result.ok) {
    // A token made before uploads existed won't have Media Library access —
    // the most likely failure, so it gets its own plain-English message.
    const err = new Error(result.status === 401 || result.status === 403
      ? "Your CX token doesn't have Media Library access. In CX, edit this app's Private Integration, add the \"medias.write\" scope (Medias → Edit), then try again."
      : `CX media upload failed: ${result.status} ${JSON.stringify(result.data)}`);
    err.statusCode = result.status === 401 || result.status === 403 ? 400 : 502;
    throw err;
  }
  const url = result.data?.url;
  if (!url || !String(url).startsWith('https://')) {
    const err = new Error('CX accepted the upload but did not return a usable https link');
    err.statusCode = 502;
    throw err;
  }
  return { fileId: result.data?.fileId ?? null, url };
}
