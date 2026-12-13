import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { ModeBadge } from "../components/ModeBadge";
import {
  activateProfileDataDirectory,
  flushProfileDataPersistence,
  getProfileDataPersistenceError,
  serializeProfileData,
  useProfileStore,
} from "../store/profiles";
import {
  getSavedDataDirectory,
  isMissingDirectoryFile,
  pickDataDirectory,
  PROFILE_DATA_FILE,
  startBackupSavePicker,
  supportsDirectoryPicker,
} from "../store/localDataFolder";

function isPickerCancelled(error: unknown) {
  return error instanceof DOMException && error.name === "AbortError";
}

export function ProfileList() {
  const navigate = useNavigate();
  const profileMap = useProfileStore((state) => state.profiles);
  const profiles = Object.values(profileMap);
  const deleteProfile = useProfileStore((state) => state.deleteProfile);
  const lockProfile = useProfileStore((state) => state.lockProfile);
  const replaceData = useProfileStore((state) => state.replaceData);
  const restoreInput = useRef<HTMLInputElement>(null);
  const [dataFolder, setDataFolder] = useState("");
  const [dataMessage, setDataMessage] = useState("");
  const [dataError, setDataError] = useState("");
  const [serverStorageAvailable, setServerStorageAvailable] = useState(false);
  const [browserFolderSelected, setBrowserFolderSelected] = useState(false);
  const [directoryPickerAvailable, setDirectoryPickerAvailable] = useState(false);
  const [profileDataReady, setProfileDataReady] = useState(useProfileStore.persist.hasHydrated());
  const [pendingDataAction, setPendingDataAction] = useState<"folder" | "backup" | null>(null);

  useEffect(() => {
    setDataError(getProfileDataPersistenceError() ?? "");
    setDirectoryPickerAvailable(supportsDirectoryPicker());
    const stopListeningForHydration = useProfileStore.persist.onFinishHydration(() => setProfileDataReady(true));
    if (useProfileStore.persist.hasHydrated()) setProfileDataReady(true);
    const handleStorageError = (event: Event) => {
      if (event instanceof CustomEvent) {
        setDataError(typeof event.detail === "string" ? event.detail : "");
      }
    };
    window.addEventListener("trading-profile-storage-error", handleStorageError);
    void (async () => {
      try {
        const handle = await getSavedDataDirectory();
        if (handle) {
          setDataFolder(handle.name);
          setBrowserFolderSelected(true);
          setServerStorageAvailable(true);
          return;
        }
        const response = await fetch("/api/dashboard-data-location");
        if (!response.ok || !response.headers.get("content-type")?.includes("application/json")) return;
        const body: unknown = await response.json();
        if (typeof body === "object" && body !== null && "directory" in body && typeof body.directory === "string") {
          setDataFolder(body.directory);
          setServerStorageAvailable(true);
        }
      } catch (error) {
        setDataError(error instanceof Error ? error.message : String(error));
      }
    })();
    return () => {
      stopListeningForHydration();
      window.removeEventListener("trading-profile-storage-error", handleStorageError);
    };
  }, []);

  function selectProfile(id: string) {
    lockProfile();
    navigate(`/profile/unlock/${id}`);
  }

  async function chooseDataFolder() {
    if (pendingDataAction) return;
    setDataError("");
    setDataMessage("");
    setPendingDataAction("folder");
    try {
      const handle = await pickDataDirectory();
      await flushProfileDataPersistence();
      const currentHandle = await getSavedDataDirectory();
      const sameFolder = currentHandle ? await currentHandle.isSameEntry(handle) : false;
      const currentData = useProfileStore.getState();
      const serializedData = serializeProfileData(currentData);

      if (!sameFolder) {
        let existingFile: FileSystemFileHandle | null = null;
        try {
          existingFile = await handle.getFileHandle(PROFILE_DATA_FILE);
        } catch (error) {
          if (!isMissingDirectoryFile(error)) throw error;
        }
        if (existingFile) {
          let existingData: string;
          try {
            existingData = serializeProfileData(JSON.parse(await (await existingFile.getFile()).text()));
          } catch {
            throw new Error(`${PROFILE_DATA_FILE} already exists in that folder and could not be validated. Choose another folder to keep its contents safe.`);
          }
          if (existingData !== serializedData) {
            throw new Error(`${PROFILE_DATA_FILE} already exists in that folder. Choose an empty folder to avoid overwriting data.`);
          }
        }
      }

      await activateProfileDataDirectory(handle, currentData);
      setDataFolder(handle.name);
      setBrowserFolderSelected(true);
      setServerStorageAvailable(true);
      setDataMessage("Your current profiles and trades are now saved in this folder. The previous copy was kept.");
    } catch (error) {
      if (isPickerCancelled(error)) return;
      setDataError(error instanceof Error ? error.message : String(error));
    } finally {
      setPendingDataAction(null);
    }
  }

  async function saveBackup() {
    if (pendingDataAction) return;
    setDataError("");
    setDataMessage("");
    setPendingDataAction("backup");
    const state = useProfileStore.getState();
    const backup = JSON.stringify({
      profiles: state.profiles,
      trades: state.trades,
      equityData: state.equityData,
    }, null, 2);
    try {
      const savePicker = startBackupSavePicker();
      if (savePicker) {
        const fileHandle = await savePicker;
        const writable = await fileHandle.createWritable();
        await writable.write(backup);
        await writable.close();
        setDataMessage(`Backup saved as ${fileHandle.name}. Keep a copy somewhere separate for safety.`);
      } else {
        const url = URL.createObjectURL(new Blob([backup], { type: "application/json" }));
        const link = document.createElement("a");
        link.href = url;
        link.download = "trading-journal-backup.json";
        link.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
        setDataMessage("Backup downloaded. Choose its destination in your browser's download settings.");
      }
    } catch (error) {
      if (isPickerCancelled(error)) return;
      setDataError(error instanceof Error ? error.message : String(error));
    } finally {
      setPendingDataAction(null);
    }
  }

  async function restoreBackup(file: File | undefined) {
    if (!file) return;
    setDataError("");
    setDataMessage("");
    try {
      const backup: unknown = JSON.parse(await file.text());
      if (!window.confirm("Restore this backup? It will replace all profiles and trades currently saved in this app.")) return;
      replaceData(backup);
      setDataMessage("Backup restored.");
    } catch (error) {
      setDataError(error instanceof Error ? error.message : String(error));
    } finally {
      if (restoreInput.current) restoreInput.current.value = "";
    }
  }

  function confirmDelete(id: string, name: string) {
    if (!window.confirm(`Are you sure you want to delete ${name}? This will permanently delete all trade data and settings for this profile.`)) return;
    deleteProfile(id);
  }

  return (
    <main className="mx-auto min-h-screen max-w-6xl px-5 py-8 sm:px-8 sm:py-12">
      <header className="mb-12 flex items-center justify-between">
        <Link to="/" className="flex items-center gap-3 text-lg font-semibold tracking-tight text-white">
          <span className="grid size-10 place-items-center rounded-xl border border-sky-400/20 bg-sky-400/10 text-sky-300">TD</span>
          Trading Desk
        </Link>
        <span className="text-xs text-slate-500">{serverStorageAvailable ? "Saved locally on this computer" : "Saved locally in this browser"}</span>
      </header>

      <section className="mb-9 max-w-2xl">
        <p className="mb-3 text-xs font-semibold uppercase tracking-[0.2em] text-sky-300">Your workspace</p>
        <h1 className="text-4xl font-semibold tracking-tight text-white sm:text-5xl">Choose a profile</h1>
        <p className="mt-4 leading-7 text-slate-400">Open a saved trading dashboard or create a backtesting, prop firm, or broker profile.</p>
      </section>

      <section className="panel mb-8 p-5 sm:p-6" aria-labelledby="local-data-heading">
        <div className="flex flex-col gap-5 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0">
            <p className="text-xs font-semibold uppercase tracking-[0.18em] text-sky-300">Data &amp; backups</p>
            <h2 id="local-data-heading" className="mt-2 text-lg font-semibold text-white">Save your journal locally</h2>
            <p className="mt-2 text-sm leading-6 text-slate-400">
              {browserFolderSelected
                ? <>Journal data is saved in the selected folder: <span className="break-all text-slate-300">{dataFolder}</span></>
                : dataFolder
                  ? <>Active data file: <span className="break-all text-slate-300">{dataFolder}\trading_profiles.json</span></>
                  : "Choose a folder for the active journal data, or save a backup file to a location you choose."}
            </p>
            {!directoryPickerAvailable && (
              <p className="mt-2 text-xs text-amber-300">Choose a data folder in a recent version of Microsoft Edge or Google Chrome. Otherwise, data stays in this browser.</p>
            )}
          </div>
          <div className="flex shrink-0 flex-wrap gap-2">
            <button className="button-quiet" type="button" onClick={chooseDataFolder} disabled={!directoryPickerAvailable || !profileDataReady || pendingDataAction !== null}>
              {pendingDataAction === "folder" ? "Opening folder picker…" : "Choose data folder"}
            </button>
            <button className="button-primary" type="button" onClick={saveBackup} disabled={pendingDataAction !== null}>
              {pendingDataAction === "backup" ? "Opening save dialog…" : "Save backup file"}
            </button>
            <button className="button-quiet" type="button" onClick={() => restoreInput.current?.click()} disabled={pendingDataAction !== null}>Restore backup</button>
            <input
              ref={restoreInput}
              className="hidden"
              type="file"
              accept=".json,application/json"
              onChange={(event) => void restoreBackup(event.currentTarget.files?.[0])}
            />
          </div>
        </div>
        {dataMessage && <p className="mt-4 text-sm text-emerald-300" role="status">{dataMessage}</p>}
        {dataError && <p className="mt-4 text-sm text-rose-300" role="alert">{dataError}</p>}
        {pendingDataAction && (
          <p className="mt-4 text-sm text-sky-300" role="status">
            Choose a location in the browser dialog, or cancel it to return to the journal.
          </p>
        )}
      </section>

      <div className="mb-5 flex items-center justify-between">
        <h2 className="text-sm font-semibold text-slate-300">Saved profiles <span className="ml-2 text-slate-500">{profiles.length}</span></h2>
        <Link className="button-primary" to="/profile/new">＋ New Profile</Link>
      </div>

      {profiles.length === 0 ? (
        <div className="panel flex min-h-64 flex-col items-center justify-center px-6 text-center">
          <span className="mb-4 grid size-12 place-items-center rounded-2xl bg-slate-800 text-2xl text-slate-300">↗</span>
          <h3 className="font-semibold text-slate-100">No profiles yet</h3>
          <p className="mt-2 max-w-sm text-sm leading-6 text-slate-500">Create your first profile to open a dashboard tailored to your trading mode.</p>
          <Link className="button-primary mt-5" to="/profile/new">Create your first profile</Link>
        </div>
      ) : (
        <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
          {profiles.map((profile) => (
            <article key={profile.id} className="panel transition hover:border-slate-700 hover:bg-slate-900/90">
              <div className="mb-6 flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <h3 className="flex items-center gap-2 truncate text-lg font-semibold text-white">
                    <svg aria-label="PIN protected" role="img" className="size-4 shrink-0 text-slate-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <rect x="4" y="10" width="16" height="11" rx="2" />
                      <path d="M8 10V7a4 4 0 1 1 8 0v3" />
                    </svg>
                    <span className="truncate">{profile.name}</span>
                  </h3>
                  <p className="mt-1 text-xs text-slate-500">Created {new Date(profile.createdAt).toLocaleDateString()}</p>
                </div>
                <ModeBadge mode={profile.mode} />
              </div>
              <p className="mb-5 text-xs text-slate-400">
                {profile.mode === "backtesting" && `${profile.backtesting?.pair} · $${profile.backtesting?.capital.toLocaleString()}`}
                {profile.mode === "propfirm" && `${profile.propfirm?.firmName} · ${profile.propfirm?.phase}`}
                {profile.mode === "broker" && `${profile.broker?.brokerName} · $${profile.broker?.capital.toLocaleString()}`}
              </p>
              <div className="flex gap-2">
                <button className="button-primary flex-1" type="button" onClick={() => selectProfile(profile.id)}>Open dashboard</button>
                <button className="button-quiet" type="button" onClick={() => confirmDelete(profile.id, profile.name)} aria-label={`Delete ${profile.name}`}>Delete</button>
              </div>
            </article>
          ))}
        </div>
      )}
      <p className="mt-10 text-center text-xs text-slate-600">
        {serverStorageAvailable
          ? "Profiles and dashboard data are saved locally in the app's data folder."
          : "Profiles and dashboard data are stored locally in this browser."}
      </p>
    </main>
  );
}
