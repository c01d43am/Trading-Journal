import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { filterTradesForProfile, isTradeForProfilePair, isTradeWithinProfileRange } from "../data/tradeFilters";
import {
  getSavedDataDirectory,
  isMissingDirectoryFile,
  readDirectoryData,
  saveDataDirectory,
  writeDirectoryData,
  type JournalDirectoryHandle,
} from "./localDataFolder";
import type { EquityPoint, Profile, Trade } from "../types";

type ProfileMap = Record<string, Profile>;
type TradeMap = Record<string, Trade[]>;
type EquityMap = Record<string, EquityPoint[]>;

interface ProfileStore {
  profiles: ProfileMap;
  trades: TradeMap;
  equityData: EquityMap;
  unlockedProfileId: string | null;
  saveProfile: (profile: Profile) => void;
  deleteProfile: (id: string) => void;
  replaceData: (data: unknown) => void;
  unlockProfile: (id: string) => void;
  lockProfile: () => void;
  addTrade: (profileId: string, trade: Omit<Trade, "profileId">) => void;
  deleteTrade: (profileId: string, tradeId: string) => void;
  clearTrades: (profileId: string) => void;
  getProfile: (id: string) => Profile | undefined;
  getTrades: (profileId: string) => Trade[];
  getEquityData: (profileId: string) => EquityPoint[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isProfile(value: unknown): value is Profile {
  if (
    !isRecord(value)
    || typeof value.id !== "string"
    || typeof value.name !== "string"
    || typeof value.createdAt !== "string"
    || (value.pin !== undefined && typeof value.pin !== "string")
  ) {
    return false;
  }
  if (value.mode === "backtesting") {
    const data = value.backtesting;
    return isRecord(data)
      && typeof data.pair === "string"
      && typeof data.dateFrom === "string"
      && typeof data.dateTo === "string"
      && typeof data.capital === "number";
  }
  if (value.mode === "propfirm") {
    const data = value.propfirm;
    return isRecord(data)
      && typeof data.firmName === "string"
      && typeof data.capital === "number"
      && typeof data.dailyDrawdownPct === "number"
      && typeof data.maxDrawdownPct === "number"
      && typeof data.targetPct === "number"
      && (data.phase === "Phase 1" || data.phase === "Phase 2" || data.phase === "Master Account");
  }
  if (value.mode === "broker") {
    const data = value.broker;
    return isRecord(data) && typeof data.brokerName === "string" && typeof data.capital === "number";
  }
  return false;
}

function startingCapital(profile: Profile) {
  if (profile.mode === "backtesting") return profile.backtesting?.capital ?? 0;
  if (profile.mode === "propfirm") return profile.propfirm?.capital ?? 0;
  return profile.broker?.capital ?? 0;
}

function initialEquity(profileId: string, capital: number): EquityPoint[] {
  return [{ profileId, label: "Start", value: capital }];
}

function getSessionProfileId() {
  return typeof sessionStorage === "undefined" ? null : sessionStorage.getItem("trading_unlocked_profile");
}

function isTrade(value: unknown, profileId: string): value is Trade {
  return isRecord(value)
    && value.profileId === profileId
    && typeof value.id === "string"
    && typeof value.symbol === "string"
    && (value.side === "Long" || value.side === "Short")
    && typeof value.pnl === "number"
    && Number.isFinite(value.pnl)
    && (value.result === "Win" || value.result === "Loss")
    && typeof value.date === "string";
}

function normalizeState(value: unknown): Pick<ProfileStore, "profiles" | "trades" | "equityData"> {
  const source = isRecord(value) && isRecord(value.state) ? value.state : value;
  if (Array.isArray(source)) {
    const profiles = source.filter(isProfile).reduce<ProfileMap>((map, profile) => {
      map[profile.id] = { ...profile, pin: profile.pin ?? "" };
      return map;
    }, {});
    const trades: TradeMap = {};
    const equityData: EquityMap = {};
    for (const profile of Object.values(profiles)) {
      trades[profile.id] = [];
      equityData[profile.id] = initialEquity(profile.id, startingCapital(profile));
    }
    return { profiles, trades, equityData };
  }
  if (!isRecord(source) || !isRecord(source.profiles)) {
    throw new Error("Invalid profile data in localStorage key \"trading_profiles\".");
  }

  const profiles: ProfileMap = {};
  const profileValues = Array.isArray(source.profiles) ? source.profiles : Object.values(source.profiles);
  for (const profile of profileValues) {
    if (!isProfile(profile)) {
      throw new Error("Invalid profile data in localStorage key \"trading_profiles\".");
    }
    profiles[profile.id] = { ...profile, pin: profile.pin ?? "" };
  }

  const trades: TradeMap = {};
  if (isRecord(source.trades)) {
    for (const [profileId, profileTrades] of Object.entries(source.trades)) {
      if (profiles[profileId] && Array.isArray(profileTrades)) {
        trades[profileId] = profileTrades.filter((trade) => isTrade(trade, profileId));
      }
    }
  }

  const equityData: EquityMap = {};
  if (isRecord(source.equityData)) {
    for (const [profileId, points] of Object.entries(source.equityData)) {
      if (profiles[profileId] && Array.isArray(points)) {
        equityData[profileId] = points.filter(
          (point): point is EquityPoint =>
            isRecord(point)
            && point.profileId === profileId
            && typeof point.label === "string"
            && typeof point.value === "number"
            && Number.isFinite(point.value),
        );
      }
    }
  }
  for (const profile of Object.values(profiles)) {
    trades[profile.id] ??= [];
    equityData[profile.id] ??= equityFromTrades(profile.id, startingCapital(profile), trades[profile.id]);
  }
  return { profiles, trades, equityData };
}

export function serializeProfileData(value: unknown) {
  return JSON.stringify(normalizeState(value));
}

let profileDataPersistenceError: string | null = null;
let profileDataWriteQueue = Promise.resolve();
let profileDataWriteBlocked = false;

class InvalidProfileDataError extends Error {}

function reportProfileDataPersistenceError(error: unknown) {
  profileDataPersistenceError = error instanceof Error ? error.message : String(error);
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("trading-profile-storage-error", {
      detail: profileDataPersistenceError,
    }));
  }
}

function clearProfileDataPersistenceError() {
  profileDataPersistenceError = null;
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("trading-profile-storage-error", { detail: null }));
  }
}

export function getProfileDataPersistenceError() {
  return profileDataPersistenceError;
}

export async function flushProfileDataPersistence() {
  await profileDataWriteQueue;
}

export async function activateProfileDataDirectory(
  handle: JournalDirectoryHandle,
  value: unknown,
) {
  await flushProfileDataPersistence();
  await writeDirectoryData(handle, serializeProfileData(value));
  await saveDataDirectory(handle);
  profileDataWriteBlocked = false;
  clearProfileDataPersistenceError();
}

function isDashboardApiUnavailable(response: Response) {
  return response.status === 404 || !response.headers.get("content-type")?.includes("application/json");
}

function parseProfileData(data: string, source: string) {
  try {
    return normalizeState(JSON.parse(data));
  } catch (error) {
    const detail = error instanceof Error ? ` ${error.message}` : "";
    throw new InvalidProfileDataError(
      `${source} could not be read.${detail} The saved data was left untouched. Restore a valid backup to continue saving.`,
    );
  }
}

function localProfileData(name: string) {
  const stored = localStorage.getItem(name);
  if (stored === null || stored.trim() === "") return null;
  const normalized = parseProfileData(stored, "Browser-stored journal data");
  return JSON.stringify({ state: normalized, version: 2 });
}

async function responseJson(response: Response, description: string): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw new Error(`${description} returned an empty or invalid response.`);
  }
}

async function saveProfileDataRemotely(data: string) {
  const response = await fetch("/api/dashboard-data", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ data }),
  });
  if (isDashboardApiUnavailable(response)) return false;
  if (!response.ok) {
    const body = await responseJson(response, "Saving dashboard data");
    const message = isRecord(body) && typeof body.error === "string" ? body.error : response.statusText;
    throw new Error(message || "Could not save dashboard data to the selected folder.");
  }
  clearProfileDataPersistenceError();
  return true;
}

const profileDataStorage = {
  async getItem(name: string) {
    let directoryHandle: JournalDirectoryHandle | null = null;
    try {
      directoryHandle = await getSavedDataDirectory();
      if (directoryHandle) {
        let data: string;
        try {
          data = await readDirectoryData(directoryHandle);
        } catch (error) {
          if (!isMissingDirectoryFile(error)) throw error;
          const localState = localProfileData(name);
          if (localState === null) return null;
          const normalized = normalizeState(JSON.parse(localState));
          data = JSON.stringify(normalized);
          await writeDirectoryData(directoryHandle, data);
        }
        const normalized = parseProfileData(data, "The selected local data file");
        profileDataWriteBlocked = false;
        clearProfileDataPersistenceError();
        localStorage.setItem(name, JSON.stringify(normalized));
        return JSON.stringify({ state: normalized, version: 2 });
      }

      const response = await fetch("/api/dashboard-data");
      if (isDashboardApiUnavailable(response)) return localProfileData(name);
      if (!response.ok) throw new Error(`Could not load dashboard data (${response.status}).`);
      const body = await responseJson(response, "Loading dashboard data");
      if (!isRecord(body) || (body.data !== null && typeof body.data !== "string")) {
        throw new Error("The local dashboard data response is invalid.");
      }
      if (body.data === null) {
        const localState = localProfileData(name);
        if (localState === null) return null;
        const normalized = normalizeState(JSON.parse(localState));
        const data = JSON.stringify(normalized);
        await saveProfileDataRemotely(data);
        return JSON.stringify({ state: normalized, version: 2 });
      }
      const normalized = parseProfileData(body.data, "The selected local data file");
      profileDataWriteBlocked = false;
      clearProfileDataPersistenceError();
      localStorage.setItem(name, JSON.stringify(normalized));
      return JSON.stringify({ state: normalized, version: 2 });
    } catch (error) {
      if (directoryHandle) profileDataWriteBlocked = true;
      reportProfileDataPersistenceError(error);
      if (error instanceof InvalidProfileDataError) profileDataWriteBlocked = true;
      try {
        return localProfileData(name);
      } catch (localError) {
        profileDataWriteBlocked = true;
        reportProfileDataPersistenceError(localError);
        return null;
      }
    }
  },
  setItem(name: string, value: string) {
    if (profileDataWriteBlocked) {
      reportProfileDataPersistenceError(
        new Error("Saving is paused because existing journal data could not be read. Restore a valid backup first; the original data has not been overwritten."),
      );
      return Promise.resolve();
    }
    const persisted: unknown = JSON.parse(value);
    const normalized = normalizeState(persisted);
    const data = JSON.stringify(normalized);
    localStorage.setItem(name, data);
    profileDataWriteQueue = profileDataWriteQueue.then(async () => {
      try {
        const directoryHandle = await getSavedDataDirectory();
        if (directoryHandle) {
          await writeDirectoryData(directoryHandle, data);
        } else {
          await saveProfileDataRemotely(data);
        }
        clearProfileDataPersistenceError();
      } catch (error) {
        reportProfileDataPersistenceError(error);
      }
    });
    return profileDataWriteQueue;
  },
  removeItem(name: string) {
    localStorage.removeItem(name);
    profileDataWriteQueue = profileDataWriteQueue.then(async () => {
      try {
        const directoryHandle = await getSavedDataDirectory();
        if (directoryHandle) {
          try {
            await directoryHandle.removeEntry("trading_profiles.json");
          } catch (error) {
            if (!isMissingDirectoryFile(error)) throw error;
          }
          return;
        }
        const response = await fetch("/api/dashboard-data", { method: "DELETE" });
        if (isDashboardApiUnavailable(response)) return;
        if (!response.ok) throw new Error(`Could not remove local dashboard data (${response.status}).`);
      } catch (error) {
        reportProfileDataPersistenceError(error);
      }
    });
    return profileDataWriteQueue;
  },
};

function equityFromTrades(profileId: string, capital: number, trades: Trade[]): EquityPoint[] {
  const scopedTrades = trades
    .filter((trade) => trade.profileId === profileId)
    .slice()
    .sort((left, right) => left.date.localeCompare(right.date));
  return scopedTrades.reduce<EquityPoint[]>((points, trade) => {
    const previous = points[points.length - 1];
    points.push({
      profileId,
      label: trade.date,
      value: Math.round((previous.value + trade.pnl) * 100) / 100,
    });
    return points;
  }, initialEquity(profileId, capital));
}

export const useProfileStore = create<ProfileStore>()(
  persist(
    (set, get) => ({
      profiles: {},
      trades: {},
      equityData: {},
      unlockedProfileId: getSessionProfileId(),
      saveProfile: (profile) =>
        set((state) => {
          const previous = state.profiles[profile.id];
          const modeChanged = previous !== undefined && previous.mode !== profile.mode;
          const nextTrades = modeChanged ? [] : state.trades[profile.id] ?? [];
          const shouldResetEquity = modeChanged || !state.equityData[profile.id];
          return {
            profiles: { ...state.profiles, [profile.id]: profile },
            trades: { ...state.trades, [profile.id]: nextTrades },
            equityData: {
              ...state.equityData,
              [profile.id]: shouldResetEquity
                ? initialEquity(profile.id, startingCapital(profile))
                : equityFromTrades(profile.id, startingCapital(profile), nextTrades),
            },
          };
        }),
      deleteProfile: (id) =>
        set((state) => {
          const profiles = { ...state.profiles };
          delete profiles[id];
          const removeProfileData = <T extends { profileId: string }>(
            recordsByProfile: Record<string, T[]>,
          ): Record<string, T[]> =>
            Object.fromEntries(
              Object.entries(recordsByProfile)
                .filter(([profileId]) => profileId !== id)
                .flatMap(([profileId, records]) => {
                  const remaining = records.filter((record) => record.profileId !== id);
                  return remaining.length ? [[profileId, remaining]] : [];
                }),
            );
          const wasUnlocked = state.unlockedProfileId === id;
          if (wasUnlocked && typeof sessionStorage !== "undefined") {
            sessionStorage.removeItem("trading_unlocked_profile");
          }
          return {
            profiles,
            trades: removeProfileData(state.trades),
            equityData: removeProfileData(state.equityData),
            ...(wasUnlocked ? { unlockedProfileId: null } : {}),
          };
        }),
      replaceData: (data) => {
        const normalized = normalizeState(data);
        profileDataWriteBlocked = false;
        clearProfileDataPersistenceError();
        if (typeof sessionStorage !== "undefined") {
          sessionStorage.removeItem("trading_unlocked_profile");
        }
        set({ ...normalized, unlockedProfileId: null });
      },
      unlockProfile: (id) => {
        sessionStorage.setItem("trading_unlocked_profile", id);
        set({ unlockedProfileId: id });
      },
      lockProfile: () => {
        sessionStorage.removeItem("trading_unlocked_profile");
        set({ unlockedProfileId: null });
      },
      addTrade: (profileId, trade) =>
        set((state) => {
          const profile = state.profiles[profileId];
          if (!profile) throw new Error(`Cannot add a trade to missing profile "${profileId}".`);
          if (
            !trade.symbol.trim()
            || (trade.side !== "Long" && trade.side !== "Short")
            || !Number.isFinite(trade.pnl)
            || !trade.date
            || !trade.time
          ) {
            throw new Error("Pair, direction, a valid P&L, date, and time are required.");
          }
          if (!isTradeWithinProfileRange(profile, trade)) {
            throw new Error("Trade date must be within the backtesting profile date range.");
          }
          if (!isTradeForProfilePair(profile, trade)) {
            throw new Error(`Trade pair must match the backtesting profile pair (${profile.backtesting?.pair}).`);
          }
          const savedTrade: Trade = { ...trade, profileId };
          const profileTrades = [...(state.trades[profileId] ?? []), savedTrade];
          return {
            trades: { ...state.trades, [profileId]: profileTrades },
            equityData: {
              ...state.equityData,
              [profileId]: equityFromTrades(profileId, startingCapital(profile), profileTrades),
            },
          };
        }),
      deleteTrade: (profileId, tradeId) =>
        set((state) => {
          const profile = state.profiles[profileId];
          if (!profile) throw new Error(`Cannot delete a trade from missing profile "${profileId}".`);
          const profileTrades = (state.trades[profileId] ?? []).filter(
            (trade) => trade.profileId === profileId && trade.id !== tradeId,
          );
          return {
            trades: { ...state.trades, [profileId]: profileTrades },
            equityData: {
              ...state.equityData,
              [profileId]: equityFromTrades(profileId, startingCapital(profile), profileTrades),
            },
          };
        }),
      clearTrades: (profileId) =>
        set((state) => {
          const profile = state.profiles[profileId];
          if (!profile) throw new Error(`Cannot clear trades from missing profile "${profileId}".`);
          return {
            trades: { ...state.trades, [profileId]: [] },
            equityData: {
              ...state.equityData,
              [profileId]: initialEquity(profileId, startingCapital(profile)),
            },
          };
        }),
      getProfile: (id) => get().profiles[id],
      getTrades: (profileId) => {
        const state = get();
        const profileTrades = (state.trades[profileId] ?? []).filter((trade) => trade.profileId === profileId);
        return filterTradesForProfile(state.profiles[profileId], profileTrades);
      },
      getEquityData: (profileId) => (get().equityData[profileId] ?? []).filter((point) => point.profileId === profileId),
    }),
    {
      name: "trading_profiles",
      storage: createJSONStorage(() => profileDataStorage),
      version: 2,
      partialize: ({ profiles, trades, equityData }) => ({ profiles, trades, equityData }),
      merge: (persisted, current) => ({ ...current, ...normalizeState(persisted) }),
    },
  ),
);
