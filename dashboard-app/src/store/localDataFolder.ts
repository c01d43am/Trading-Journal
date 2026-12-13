const DATABASE_NAME = "trading-journal-local-data";
const STORE_NAME = "handles";
const HANDLE_KEY = "profile-data-folder";
export const PROFILE_DATA_FILE = "trading_profiles.json";

export type JournalDirectoryHandle = FileSystemDirectoryHandle & {
  queryPermission: (descriptor: { mode: "read" | "readwrite" }) => Promise<PermissionState>;
  isSameEntry: (other: FileSystemHandle) => Promise<boolean>;
};

type DirectoryPickerWindow = Window & {
  showDirectoryPicker?: (options?: { mode?: "read" | "readwrite" }) => Promise<FileSystemDirectoryHandle>;
};

type SaveFilePickerWindow = Window & {
  showSaveFilePicker?: (options?: {
    suggestedName?: string;
    types?: Array<{ description: string; accept: Record<string, string[]> }>;
  }) => Promise<FileSystemFileHandle>;
};

function openHandleDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) {
        request.result.createObjectStore(STORE_NAME);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Could not open browser storage for the selected data folder."));
    request.onblocked = () => reject(new Error("Browser storage for the selected data folder is blocked by another tab."));
  });
}

export function supportsDirectoryPicker() {
  return typeof (window as DirectoryPickerWindow).showDirectoryPicker === "function";
}

export async function pickDataDirectory(): Promise<JournalDirectoryHandle> {
  const picker = (window as DirectoryPickerWindow).showDirectoryPicker;
  if (!picker) {
    throw new Error("Folder selection requires a recent version of Microsoft Edge or Google Chrome.");
  }
  return await picker.call(window, { mode: "readwrite" }) as JournalDirectoryHandle;
}

export function startBackupSavePicker() {
  const picker = (window as SaveFilePickerWindow).showSaveFilePicker;
  if (!picker) return null;
  return picker.call(window, {
    suggestedName: "trading-journal-backup.json",
    types: [{ description: "Trading Journal backup", accept: { "application/json": [".json"] } }],
  });
}

export async function getSavedDataDirectory(): Promise<JournalDirectoryHandle | null> {
  const database = await openHandleDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, "readonly");
    const request = transaction.objectStore(STORE_NAME).get(HANDLE_KEY);
    request.onsuccess = () => resolve((request.result as JournalDirectoryHandle | undefined) ?? null);
    request.onerror = () => reject(request.error ?? new Error("Could not read the selected data folder."));
    transaction.oncomplete = () => database.close();
    transaction.onerror = () => {
      database.close();
      reject(transaction.error ?? new Error("Could not read the selected data folder."));
    };
    transaction.onabort = () => {
      database.close();
      reject(transaction.error ?? new Error("Could not read the selected data folder."));
    };
  });
}

export async function saveDataDirectory(handle: JournalDirectoryHandle): Promise<void> {
  const database = await openHandleDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, "readwrite");
    transaction.objectStore(STORE_NAME).put(handle, HANDLE_KEY);
    transaction.oncomplete = () => {
      database.close();
      resolve();
    };
    transaction.onerror = () => {
      database.close();
      reject(transaction.error ?? new Error("Could not remember the selected data folder."));
    };
    transaction.onabort = () => {
      database.close();
      reject(transaction.error ?? new Error("Could not remember the selected data folder."));
    };
  });
}

export function isMissingDirectoryFile(error: unknown) {
  return error instanceof DOMException && error.name === "NotFoundError";
}

export async function readDirectoryData(handle: JournalDirectoryHandle): Promise<string> {
  const permission = await handle.queryPermission({ mode: "readwrite" });
  if (permission !== "granted") {
    throw new Error("Access to the selected data folder has expired. Select the folder again to restore access.");
  }
  const fileHandle = await handle.getFileHandle(PROFILE_DATA_FILE);
  return (await fileHandle.getFile()).text();
}

export async function writeDirectoryData(handle: JournalDirectoryHandle, data: string): Promise<void> {
  const permission = await handle.queryPermission({ mode: "readwrite" });
  if (permission !== "granted") {
    throw new Error("Access to the selected data folder has expired. Select the folder again to restore access.");
  }
  const fileHandle = await handle.getFileHandle(PROFILE_DATA_FILE, { create: true });
  const writable = await fileHandle.createWritable();
  await writable.write(data);
  await writable.close();
}