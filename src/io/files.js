// File open/save. Uses the File System Access API where available (Chrome/Edge),
// falls back to <input type=file> / download-blob elsewhere.

// Asked each time rather than once at load: a picker a browser adds or a test
// stubs after this module has run is still a picker, and a constant read at
// import time would send every Open and Save down the download path forever.
const hasOpenPicker = () => typeof window.showOpenFilePicker === 'function';
const hasSavePicker = () => typeof window.showSaveFilePicker === 'function';
const hasDirectoryPicker = () => typeof window.showDirectoryPicker === 'function';

/** Open one file, returns { name, buffer } or null if cancelled. */
export async function openFile(accept) {
  if (hasOpenPicker()) {
    try {
      const [handle] = await window.showOpenFilePicker({
        types: [{ description: accept.description, accept: accept.mime }],
      });
      const file = await handle.getFile();
      return { name: file.name, buffer: await file.arrayBuffer(), handle };
    } catch (err) {
      if (err.name === 'AbortError') return null;
      throw err;
    }
  }
  return new Promise((resolve, reject) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept.extensions.join(',');
    // Attached while the dialog is open: a file input nothing references can be
    // collected before the user has chosen (Safari does), and then neither
    // change nor cancel ever fires — an Open that never answers.
    input.style.display = 'none';
    document.body.append(input);
    const done = (fn, value) => { input.remove(); fn(value); };
    input.onchange = async () => {
      const file = input.files[0];
      if (!file) return done(resolve, null);
      // a file the browser cannot read (too big for memory, gone since it was
      // picked) rejects here, and a promise nobody settles is an Open that never
      // answers: no file, no message
      try {
        done(resolve, { name: file.name, buffer: await file.arrayBuffer(), handle: null });
      } catch (err) {
        done(reject, err);
      }
      return undefined;
    };
    input.oncancel = () => done(resolve, null);
    input.click();
  });
}

/**
 * Save text/blob to disk.
 *
 * @returns true when it was written where the user chose, 'downloads' when it
 *   was handed to the browser's download folder instead (no picker, or the
 *   picker was refused for want of a recent click — so the user did not choose
 *   a place and should be told where it went), false when the user cancelled
 *   the dialog — so a caller never reports "saved" for a file nobody saved,
 *   which is what every caller used to do.
 */
export async function saveFile(suggestedName, content, accept) {
  const blob = content instanceof Blob ? content : new Blob([content]);
  const name = safeFileName(suggestedName, 'untitled');
  if (hasSavePicker()) {
    try {
      const handle = await window.showSaveFilePicker({
        suggestedName: name,
        types: [{ description: accept.description, accept: accept.mime }],
      });
      const writable = await handle.createWritable();
      try {
        await writable.write(blob);
        await writable.close();
      } catch (err) {
        await writable.abort().catch(() => {});
        throw err;
      }
      return true;
    } catch (err) {
      if (err.name === 'AbortError') return false;
      // The picker only opens inside a click. A program that took a while to
      // compute has used up the click by the time it is ready to save, and the
      // browser answers with a security error rather than a dialog. The file is
      // still wanted: let it land in Downloads instead of reporting a failure.
      if (!needsGesture(err)) throw err;
    }
  }
  download(blob, name);
  return 'downloads';
}

/** The picker was refused for want of a recent click, not for anything wrong with the file. */
function needsGesture(err) {
  return err?.name === 'SecurityError' || err?.name === 'NotAllowedError';
}

/**
 * The download path: a link to the blob, clicked. The URL is let go a little
 * later rather than in the same tick — some browsers only start reading the
 * blob after the click has returned, and revoking it first is a download of
 * nothing.
 */
function download(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/**
 * Write several files at once, into a folder the user picks.
 *
 * One save dialog per file is not a feature, it is a punishment: a program with
 * a dozen operations is a dozen modal pickers to click through, and getting one
 * of them wrong means starting again. Where the browser can ask for a directory
 * it asks once and writes all of them into it.
 *
 * The fallback is the download path, which cannot ask anything — the files land
 * wherever downloads land. That is worse but it is not a dead end, and a browser
 * without the directory picker has no better answer to offer.
 *
 * @param files [{ name, content }]
 * @returns { written, folder } — folder is null on the download path
 */
export async function saveFiles(files) {
  if (files.length === 0) return { written: 0, folder: null };
  if (hasDirectoryPicker()) {
    let dir = null;
    try {
      dir = await window.showDirectoryPicker({ mode: 'readwrite' });
    } catch (err) {
      if (err.name === 'AbortError') return { written: 0, folder: null };
      if (!needsGesture(err)) throw err;
    }
    if (dir) {
      for (const { name, content } of files) {
        const handle = await dir.getFileHandle(name, { create: true });
        const writable = await handle.createWritable();
        try {
          await writable.write(content instanceof Blob ? content : new Blob([content]));
          await writable.close();
        } catch (err) {
          // as saveFile does: a half-written file is not left under the name
          await Promise.resolve(writable.abort?.()).catch(() => {});
          throw err;
        }
      }
      return { written: files.length, folder: dir.name };
    }
  }
  for (const { name, content } of files) {
    download(content instanceof Blob ? content : new Blob([content]), name);
  }
  return { written: files.length, folder: null };
}

/**
 * A filename that survives being written to a real filesystem.
 *
 * Operation names are free text and routinely contain slashes ("rough 1/2
 * depth") and colons — both of which are path syntax, not characters. Without
 * this, "Face ⌀12" writes fine and "rough 1/2" silently creates a folder or
 * throws, depending on the platform.
 *
 * Windows adds three of its own: a device name (CON, PRN, AUX, NUL, COM1–9,
 * LPT1–9) is not a file whatever extension follows it, so an operation called
 * "Aux" cannot be exported as `Aux.ngc`; a name may not end in a dot or a space;
 * and a full path of more than 260 characters fails, so the name is capped well
 * under what a folder of any depth leaves room for.
 */
const DEVICE_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const MAX_FILE_NAME = 100;

export function safeFileName(name, fallback = 'operation') {
  let cleaned = String(name ?? '')
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/[\\/:*?"<>|]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .slice(0, MAX_FILE_NAME)
    .replace(/[. ]+$/, '');
  // the device name is what comes before the first dot: `con.txt` is CON too
  if (DEVICE_NAME.test(cleaned.split('.')[0].trim())) cleaned = `_${cleaned}`;
  return cleaned || fallback;
}

export const ACCEPT = {
  // One "Open Model" that takes both, because from the user's side they are
  // the same intention — get the shape into the app. A DXF is not a solid and
  // becomes a drawing rather than a model; see actions/files.js.
  model: {
    description: 'Models and drawings',
    extensions: ['.stl', '.obj', '.step', '.stp', '.iges', '.igs', '.dxf'],
    mime: {
      'application/octet-stream': ['.stl', '.obj', '.step', '.stp', '.iges', '.igs'],
      'image/vnd.dxf': ['.dxf'],
    },
  },
  // What holds the work: a vice, a chuck, a fixture plate. Solids only — a DXF
  // has no height to keep a tool out of.
  fixture: {
    description: 'Fixture models',
    extensions: ['.stl', '.obj', '.step', '.stp', '.iges', '.igs'],
    mime: { 'application/octet-stream': ['.stl', '.obj', '.step', '.stp', '.iges', '.igs'] },
  },
  project: {
    description: 'CNCAM project',
    extensions: ['.cncam'],
    mime: { 'application/json': ['.cncam'] },
  },
  toolLibrary: {
    description: 'CNCAM tool library',
    extensions: ['.json'],
    mime: { 'application/json': ['.json'] },
  },
  // .ngc first: it is what every export here is called (LinuxCNC's own
  // extension), and it was missing — so Check a file listed every program but
  // the ones this app writes, and the save dialog filtered on a type the name
  // it suggested did not have.
  gcode: {
    description: 'G-code',
    extensions: ['.ngc', '.nc', '.gcode', '.tap', '.cnc'],
    mime: { 'text/plain': ['.ngc', '.nc', '.gcode', '.tap', '.cnc'] },
  },
};
