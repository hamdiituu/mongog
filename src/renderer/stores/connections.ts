import { useExportJobsStore } from './exports.js';
import { useDataTransferStore } from './data-transfer.js';
import { isDatabaseRenameActive } from './database-renames.js';
import { create } from 'zustand';
import type {
  ConnectionGroup,
  ConnectionProfile,
  ConnectionDraftRequest,
  SaveAndConnectResult,
  TestConnectionResult,
} from '../../shared/domain/connections.js';
import type { ConnectionState as RuntimeConnectionState, DatabaseRenameProgressEvent } from '../../shared/domain/index.js';
import { useSchemaCache } from './schema-cache.js';
import { useWorkspaceStore } from './workspace.js';
import { useSavedLibraryStore } from './saved.js';
import { isUnreadableSecret, UNREADABLE_SECRET } from '../components/Connections/connection-draft.js';

interface ConnectedInfo {
  pid?: number;
  serverVersion?: string;
}

interface DbInfo {
  name: string;
}

interface CollectionInfo {
  name: string;
  type?: string;
}

interface IdleDisconnectInfo {
  since: number;
  idleTimeoutMS: number;
}

interface ConnectionState {
  connecting: Record<string, boolean>;
  disconnected: Record<string, boolean>;
  groups: ConnectionGroup[];
  profiles: ConnectionProfile[];
  connected: Record<string, ConnectedInfo>;
  runtimeEpochs: Record<string, number>;
  errors: Record<string, string>;
  /** Profiles whose saved password could not be read and has to be entered again. */
  unreadableSecrets: Record<string, true>;
  idleDisconnects: Record<string, IdleDisconnectInfo>;
  selectedGroupId: string | null;
  selectedProfileId: string | null;
  expandedGroupIds: Set<string>;
  expandedProfileIds: Set<string>;
  expandedDatabaseIds: Set<string>;
  documentsChanged?: { connectionId: string; database: string; collections: Set<string> };
  databases: Record<string, DbInfo[]>;
  collections: Record<string, CollectionInfo[]>;
  collectionsLoading: Record<string, boolean>;
  loading: boolean;

  load: () => Promise<void>;
  selectGroup: (id: string | null) => void;
  selectProfile: (id: string | null) => void;
  toggleGroup: (id: string) => void;
  toggleProfile: (id: string) => void;
  toggleDatabase: (connId: string, dbName: string) => void;
  loadDatabases: (connId: string) => Promise<void>;
  loadCollections: (connId: string, dbName: string) => Promise<void>;
  refreshDatabases: (connId: string) => Promise<void>;
  refreshCollections: (connId: string, dbName: string) => Promise<void>;
  createDatabase: (connId: string, dbName: string, collection: string) => Promise<void>;
  startDatabaseRename: (connId: string, dbName: string, newDbName: string) => Promise<string>;
  applyDatabaseRenameProgress: (event: DatabaseRenameProgressEvent) => Promise<void>;
  renameCollection: (connId: string, dbName: string, oldName: string, newName: string) => Promise<void>;
  dropCollection: (connId: string, dbName: string, collection: string) => Promise<void>;
  dropDatabase: (connId: string, dbName: string) => Promise<void>;
  createGroup: (name: string) => Promise<ConnectionGroup>;
  updateGroup: (g: ConnectionGroup) => Promise<void>;
  deleteGroup: (id: string) => Promise<void>;
  createProfile: (input: {
    name: string; uri: string; groupId?: string | null;
    defaultDatabase?: string; readOnly?: boolean; color?: string;
    options?: { username?: string };
    secret?: { password?: string; uriOverride?: string };
  }) => Promise<ConnectionProfile>;
  updateProfile: (id: string, input: Partial<ConnectionProfile & { uri?: string }>) => Promise<ConnectionProfile>;
  moveProfileToGroup: (profileId: string, groupId: string | null) => Promise<void>;
  deleteProfile: (id: string) => Promise<void>;
  testDraft: (input: ConnectionDraftRequest) => Promise<TestConnectionResult>;
  saveAndConnect: (input: ConnectionDraftRequest) => Promise<SaveAndConnectResult>;
  connect: (profileId: string) => Promise<void>;
  disconnect: (profileId: string) => Promise<void>;
  refreshConnected: () => Promise<void>;
  applyRuntimeState: (state: RuntimeConnectionState & { connectionId: string }) => void;
}

// A request may complete after a later user action or runtime replacement.
const generations = new Map<string, number>();
function advance(id: string) {
  const next = (generations.get(id) ?? 0) + 1;
  generations.set(id, next);
  return next;
}

export const useConnectionStore = create<ConnectionState>()((set, get) => ({
  groups: [],
  profiles: [],
  connected: {},
  connecting: {},
  disconnected: {},
  runtimeEpochs: {},
  errors: {},
  unreadableSecrets: {},
  idleDisconnects: {},
  selectedGroupId: null,
  selectedProfileId: null,
  expandedGroupIds: new Set(),
  expandedProfileIds: new Set(),
  expandedDatabaseIds: new Set(),
  databases: {},
  collections: {},
  collectionsLoading: {},
  loading: false,

  load: async () => {
    const snapshot = get().connected;
    set({ loading: true });
    try {
      const [groups, profiles, connectedIds] = await Promise.all([
        window.mongog.connections.listGroups(),
        window.mongog.connections.listProfiles(),
        window.mongog.connections.listConnected(),
      ]);
      const connected: Record<string, ConnectedInfo> = {};
      for (const id of connectedIds) {
        const state = await window.mongog.connections.getState(id);
        if (!get().disconnected[id] && state.status === 'connected') {
          connected[id] = { pid: state.pid, serverVersion: state.serverVersion };
        }
      }
      set({
        groups,
        profiles,
        connected: get().connected === snapshot ? connected : get().connected,
        expandedGroupIds: new Set(groups.filter((group) => !group.collapsed).map((group) => group.id)),
      });
    } finally {
      set({ loading: false });
    }
  },

  selectGroup: (id) => set({ selectedGroupId: id, selectedProfileId: null }),
  selectProfile: (id) => set({ selectedProfileId: id, selectedGroupId: null }),

  toggleGroup: (id) => {
    const next = new Set(get().expandedGroupIds);
    const isExpanded = next.has(id);
    if (isExpanded) next.delete(id); else next.add(id);

    const group = get().groups.find((candidate) => candidate.id === id);
    if (!group) {
      set({ expandedGroupIds: next });
      return;
    }

    const updated = { ...group, collapsed: isExpanded };
    set({
      expandedGroupIds: next,
      groups: get().groups.map((candidate) => (candidate.id === id ? updated : candidate)),
    });
    void window.mongog.connections.updateGroup(updated).catch(() => {
      const restoredExpanded = new Set(get().expandedGroupIds);
      if (isExpanded) restoredExpanded.add(id); else restoredExpanded.delete(id);
      set({
        expandedGroupIds: restoredExpanded,
        groups: get().groups.map((candidate) => (candidate.id === id ? group : candidate)),
      });
    });
  },

  toggleProfile: (id) => {
    const next = new Set(get().expandedProfileIds);
    if (next.has(id)) {
      next.delete(id);
    } else {
      next.add(id);
      void get().loadDatabases(id);
    }
    set({ expandedProfileIds: next });
  },

  toggleDatabase: (connId, dbName) => {
    const key = `${connId}:${dbName}`;
    const next = new Set(get().expandedDatabaseIds);
    if (next.has(key)) {
      next.delete(key);
    } else {
      next.add(key);
      void get().loadCollections(connId, dbName);
    }
    set({ expandedDatabaseIds: next });
  },

  loadDatabases: async (connId) => {
    if (get().disconnected[connId]) return;
    const generation = generations.get(connId);
    if (get().databases[connId]) return;
    try {
      const dbs = await window.mongog.query.listDatabases(connId);
      if (generation !== generations.get(connId)) return;
      set((s) => ({ databases: { ...s.databases, [connId]: dbs } }));
    } catch {
      // Connection may have been disconnected.
    }
  },

  loadCollections: async (connId, dbName) => {
    if (get().disconnected[connId]) return;
    const generation = generations.get(connId);
    const key = `${connId}:${dbName}`;
    if (Object.hasOwn(get().collections, key) || get().collectionsLoading[key]) return;
    set((state) => ({
      collectionsLoading: { ...state.collectionsLoading, [key]: true },
    }));
    try {
      const cols = await window.mongog.query.listCollections(connId, dbName);
      if (generation !== generations.get(connId)) return;
      set((s) => ({ collections: { ...s.collections, [key]: cols } }));
    } catch {
      // Connection may have been disconnected.
    } finally {
      set((state) => {
        if (generation !== generations.get(connId)) return state;
        const collectionsLoading = { ...state.collectionsLoading };
        delete collectionsLoading[key];
        return { collectionsLoading };
      });
    }
  },

  refreshDatabases: async (connId) => {
    if (get().disconnected[connId]) return;
    const generation = generations.get(connId);
    const dbs = await window.mongog.query.listDatabases(connId);
    if (generation !== generations.get(connId)) return;
    set((state) => ({ databases: { ...state.databases, [connId]: dbs } }));
  },

  refreshCollections: async (connId, dbName) => {
    if (get().disconnected[connId]) return;
    const generation = generations.get(connId);
    const key = `${connId}:${dbName}`;
    set((state) => ({
      collectionsLoading: { ...state.collectionsLoading, [key]: true },
    }));
    try {
      const values = await window.mongog.query.listCollections(connId, dbName);
      if (generation !== generations.get(connId)) return;
      set((state) => ({ collections: { ...state.collections, [key]: values } }));
    } finally {
      set((state) => {
        if (generation !== generations.get(connId)) return state;
        const collectionsLoading = { ...state.collectionsLoading };
        delete collectionsLoading[key];
        return { collectionsLoading };
      });
    }
  },

  createDatabase: async (connId, dbName, collection) => {
    const created = await window.mongog.query.createDatabase({
      connectionId: connId,
      database: dbName,
      collection,
    });
    const key = `${connId}:${created.database}`;
    set((state) => {
      const databases = state.databases[connId] ?? [];
      const expandedProfileIds = new Set(state.expandedProfileIds);
      const expandedDatabaseIds = new Set(state.expandedDatabaseIds);
      expandedProfileIds.add(connId);
      expandedDatabaseIds.add(key);
      return {
        databases: {
          ...state.databases,
          [connId]: databases.some((item) => item.name === created.database)
            ? databases
            : [...databases, { name: created.database }],
        },
        collections: { ...state.collections, [key]: [{ name: created.collection, type: 'collection' }] },
        expandedProfileIds,
        expandedDatabaseIds,
      };
    });
  },

  startDatabaseRename: async (connId, dbName, newDbName) => {
    const result = await window.mongog.query.startDatabaseRename({
      connectionId: connId,
      database: dbName,
      newDatabase: newDbName,
    });
    return result.jobId;
  },

  applyDatabaseRenameProgress: async (event) => {
    if (event.status !== 'completed' && event.status !== 'failed') return;
    const oldKey = `${event.connectionId}:${event.sourceDatabase}`;
    const newKey = `${event.connectionId}:${event.targetDatabase}`;
    if (event.status === 'completed') {
      set((state) => {
        const collections = { ...state.collections };
        const moved = collections[oldKey] ?? (event.movedCollections ?? []).map((name) => ({ name, type: 'collection' }));
        delete collections[oldKey];
        collections[newKey] = moved;
        const collectionsLoading = { ...state.collectionsLoading };
        delete collectionsLoading[oldKey];
        const expandedDatabaseIds = new Set(state.expandedDatabaseIds);
        expandedDatabaseIds.delete(oldKey);
        expandedDatabaseIds.add(newKey);
        return {
          databases: {
            ...state.databases,
            [event.connectionId]: (state.databases[event.connectionId] ?? []).map((item) => (
              item.name === event.sourceDatabase ? { name: event.targetDatabase } : item
            )),
          },
          profiles: state.profiles.map((profile) => (
            profile.id === event.connectionId && profile.defaultDatabase === event.sourceDatabase
              ? { ...profile, defaultDatabase: event.targetDatabase }
              : profile
          )),
          collections,
          collectionsLoading,
          expandedDatabaseIds,
        };
      });
      useSchemaCache.getState().invalidateConnection(event.connectionId);
      useWorkspaceStore.getState().renameDatabaseContext(
        event.connectionId,
        event.sourceDatabase,
        event.targetDatabase,
      );
      await Promise.all([
        get().refreshDatabases(event.connectionId).catch(() => undefined),
        get().refreshCollections(event.connectionId, event.targetDatabase).catch(() => undefined),
        useSavedLibraryStore.getState().load().catch(() => undefined),
      ]);
      return;
    }

    set((state) => {
      const collections = { ...state.collections };
      delete collections[oldKey];
      delete collections[newKey];
      return { collections };
    });
    useSchemaCache.getState().invalidateConnection(event.connectionId);
    await get().refreshDatabases(event.connectionId).catch(() => undefined);
    const names = new Set((get().databases[event.connectionId] ?? []).map((item) => item.name));
    await Promise.all([event.sourceDatabase, event.targetDatabase]
      .filter((name) => names.has(name))
      .map((name) => get().refreshCollections(event.connectionId, name).catch(() => undefined)));
  },

  renameCollection: async (connId, dbName, oldName, newName) => {
    await window.mongog.query.collectionRename({
      connectionId: connId,
      database: dbName,
      collection: oldName,
      newName,
    });
    const key = `${connId}:${dbName}`;
    set((state) => ({
      collections: {
        ...state.collections,
        [key]: (state.collections[key] ?? []).map((item) => (
          item.name === oldName ? { ...item, name: newName } : item
        )),
      },
    }));
    useSchemaCache.getState().invalidate(connId, dbName, oldName);
    useSchemaCache.getState().invalidate(connId, dbName, newName);
    useWorkspaceStore.getState().renameCollectionContext(connId, dbName, oldName, newName);
    await useSavedLibraryStore.getState().load();
  },

  dropCollection: async (connId, dbName, collection) => {
    await window.mongog.query.collectionDrop(connId, dbName, collection);
    const key = `${connId}:${dbName}`;
    set((state) => ({
      collections: {
        ...state.collections,
        [key]: (state.collections[key] ?? []).filter((item) => item.name !== collection),
      },
    }));
    useSchemaCache.getState().invalidate(connId, dbName, collection);
    useWorkspaceStore.getState().closeNamespaceTabs(connId, dbName, collection);
  },

  dropDatabase: async (connId, dbName) => {
    await window.mongog.query.databaseDrop(connId, dbName);
    const key = `${connId}:${dbName}`;
    set((state) => {
      const collections = { ...state.collections };
      delete collections[key];
      const collectionsLoading = { ...state.collectionsLoading };
      delete collectionsLoading[key];
      const expandedDatabaseIds = new Set(state.expandedDatabaseIds);
      expandedDatabaseIds.delete(key);
      return {
        databases: {
          ...state.databases,
          [connId]: (state.databases[connId] ?? []).filter((item) => item.name !== dbName),
        },
        collections,
        collectionsLoading,
        expandedDatabaseIds,
      };
    });
    useSchemaCache.getState().invalidateConnection(connId);
    useWorkspaceStore.getState().closeNamespaceTabs(connId, dbName);
  },

  createGroup: async (name) => {
    const g = await window.mongog.connections.createGroup(name);
    const expandedGroupIds = new Set(get().expandedGroupIds);
    expandedGroupIds.add(g.id);
    set({ groups: [...get().groups, g], expandedGroupIds });
    return g;
  },

  updateGroup: async (g) => {
    await window.mongog.connections.updateGroup(g);
    set({ groups: get().groups.map((x) => (x.id === g.id ? g : x)) });
  },

  deleteGroup: async (id) => {
    await window.mongog.connections.deleteGroup(id);
    const expandedGroupIds = new Set(get().expandedGroupIds);
    expandedGroupIds.delete(id);
    set({
      groups: get().groups.filter((x) => x.id !== id),
      profiles: get().profiles.map((profile) => (
        profile.groupId === id ? { ...profile, groupId: null } : profile
      )),
      expandedGroupIds,
      selectedGroupId: get().selectedGroupId === id ? null : get().selectedGroupId,
    });
  },

  createProfile: async (input) => {
    const p = await window.mongog.connections.createProfile(input);
    set({ profiles: [...get().profiles, p] });
    return p;
  },

  updateProfile: async (id, input) => {
    const p = await window.mongog.connections.updateProfile(id, input);
    set({ profiles: get().profiles.map((x) => (x.id === id ? p : x)) });
    return p;
  },

  moveProfileToGroup: async (profileId, groupId) => {
    await get().updateProfile(profileId, { groupId });
  },

  deleteProfile: async (id) => {
    await window.mongog.connections.deleteProfile(id);
    const connected = { ...get().connected };
    delete connected[id];
    const databases = { ...get().databases };
    delete databases[id];
    const collections = Object.fromEntries(
      Object.entries(get().collections).filter(([key]) => !key.startsWith(`${id}:`)),
    );
    const collectionsLoading = Object.fromEntries(
      Object.entries(get().collectionsLoading).filter(([key]) => !key.startsWith(`${id}:`)),
    );
    const expandedProfileIds = new Set(get().expandedProfileIds);
    expandedProfileIds.delete(id);
    const expandedDatabaseIds = new Set(
      [...get().expandedDatabaseIds].filter((key) => !key.startsWith(`${id}:`)),
    );
    const errors = { ...get().errors };
    delete errors[id];
    const idleDisconnects = { ...get().idleDisconnects };
    delete idleDisconnects[id];
    useSchemaCache.getState().invalidateConnection(id);
    useWorkspaceStore.getState().detachConnection(id);
    set({
      profiles: get().profiles.filter((x) => x.id !== id),
      connected,
      databases,
      collections,
      collectionsLoading,
      expandedProfileIds,
      expandedDatabaseIds,
      selectedProfileId: get().selectedProfileId === id ? null : get().selectedProfileId,
      errors,
      idleDisconnects,
    });
    await useSavedLibraryStore.getState().load();
  },

  testDraft: (input) => window.mongog.connections.testDraft(input),

  saveAndConnect: async (input) => {
    const generation = input.profileId ? advance(input.profileId) : undefined;
    if (input.profileId) set({ disconnected: { ...get().disconnected, [input.profileId]: false } });
    const result = await window.mongog.connections.saveAndConnect(input);
    if (!result.profile) return result;
    const profile = result.profile;
    const state = result.connected ? await window.mongog.connections.getState(profile.id) : null;
    if (get().disconnected[profile.id] || (input.profileId && generations.get(profile.id) !== generation)) {
      return { ...result, connected: false };
    }
    const unreadableSecrets = { ...get().unreadableSecrets };
    delete unreadableSecrets[profile.id];
    const exists = get().profiles.some((candidate) => candidate.id === profile.id);
    const profiles = exists
      ? get().profiles.map((candidate) => (candidate.id === profile.id ? profile : candidate))
      : [...get().profiles, profile];
    const connected = { ...get().connected };
    const errors = { ...get().errors };
    const idleDisconnects = { ...get().idleDisconnects };
    const databases = { ...get().databases };
    delete databases[profile.id];
    const collections = Object.fromEntries(
      Object.entries(get().collections).filter(([key]) => !key.startsWith(`${profile.id}:`)),
    );
    const collectionsLoading = Object.fromEntries(
      Object.entries(get().collectionsLoading).filter(([key]) => !key.startsWith(`${profile.id}:`)),
    );
    const expandedProfileIds = new Set(get().expandedProfileIds);
    useSchemaCache.getState().invalidateConnection(profile.id);
    if (result.connected) {
      if (state?.status === 'connected') {
        connected[profile.id] = { pid: state.pid, serverVersion: state.serverVersion };
      }
      delete errors[profile.id];
      delete idleDisconnects[profile.id];
      expandedProfileIds.add(profile.id);
    } else {
      delete connected[profile.id];
      if (result.connectionError) errors[profile.id] = result.connectionError.message;
    }
    set({
      profiles,
      connected,
      errors,
      unreadableSecrets,
      idleDisconnects,
      databases,
      collections,
      collectionsLoading,
      expandedProfileIds,
      selectedProfileId: profile.id,
    });
    if (result.connected) void get().loadDatabases(profile.id);
    return result;
  },

  connect: async (profileId) => {
    const generation = advance(profileId);
    set({
      connecting: { ...get().connecting, [profileId]: true },
      disconnected: { ...get().disconnected, [profileId]: false },
    });
    try {
      try {
        await window.mongog.connections.connect(profileId);
      } catch (error) {
        if (generation !== generations.get(profileId)) return;
        if (!isUnreadableSecret(error)) throw error;
        set((current) => ({ unreadableSecrets: { ...current.unreadableSecrets, [profileId]: true } }));
        useWorkspaceStore.getState().openConnections({ mode: 'edit', profileId });
        throw { ...error, message: UNREADABLE_SECRET };
      }
      if (generation !== generations.get(profileId)) return;
      const state = await window.mongog.connections.getState(profileId);
      if (generation !== generations.get(profileId)) return;
      const connected = { ...get().connected };
      const idleDisconnects = { ...get().idleDisconnects };
      delete idleDisconnects[profileId];
      if (state.status === 'connected') {
        connected[profileId] = { pid: state.pid, serverVersion: state.serverVersion };
        const errors = { ...get().errors };
        const expandedProfileIds = new Set(get().expandedProfileIds);
        expandedProfileIds.add(profileId);
        delete errors[profileId];
        set({ connected, errors, idleDisconnects, expandedProfileIds });
        void get().loadDatabases(profileId);
      } else {
        delete connected[profileId];
        set({ connected, idleDisconnects });
      }
    } finally {
      if (generation === generations.get(profileId)) set({ connecting: { ...get().connecting, [profileId]: false } });
    }
  },

  disconnect: async (profileId) => {
    if (isDatabaseRenameActive(profileId)) throw new Error('A database rename is in progress on this connection.');
    advance(profileId);
    useSchemaCache.getState().invalidateConnection(profileId);
    get().applyRuntimeState({ connectionId: profileId, status: 'disconnected' });
    const errors = { ...get().errors };
    delete errors[profileId];
    set({
      errors,
      connecting: { ...get().connecting, [profileId]: false },
      disconnected: { ...get().disconnected, [profileId]: true },
    });
    const message = 'Connection closed before the operation completed.';
    useWorkspaceStore.getState().failExecutionsForConnection(profileId, message);
    useExportJobsStore.getState().failConnection(profileId, message);
    useDataTransferStore.getState().failConnection(profileId, message);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        window.mongog.connections.disconnect(profileId),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Disconnect was not acknowledged.')), 2500);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  },

  refreshConnected: async () => {
    const snapshot = get().connected;
    const connectedIds = await window.mongog.connections.listConnected();
    const connected: Record<string, ConnectedInfo> = {};
    for (const id of connectedIds) {
      const state = await window.mongog.connections.getState(id);
      if (!get().disconnected[id] && state.status === 'connected') {
        connected[id] = { pid: state.pid, serverVersion: state.serverVersion };
      }
    }
    if (get().connected === snapshot) set({ connected });
  },

  applyRuntimeState: (state) => {
    const { connectionId } = state;
    if (get().disconnected[connectionId]) return;
    const connected = { ...get().connected };
    const idleDisconnects = { ...get().idleDisconnects };
    const runtimeEpochs = { ...get().runtimeEpochs };
    if (state.status === 'connected') {
      connected[connectionId] = {
        pid: state.runtimePid,
        serverVersion: state.serverVersion,
      };
      const errors = { ...get().errors };
      const expandedProfileIds = new Set(get().expandedProfileIds);
      expandedProfileIds.add(connectionId);
      delete errors[connectionId];
      delete idleDisconnects[connectionId];
      set({ connected, errors, idleDisconnects, expandedProfileIds });
      void get().loadDatabases(connectionId);
      return;
    }
    if (state.status === 'connecting') {
      delete idleDisconnects[connectionId];
      set({ idleDisconnects });
      return;
    }

    if (state.status === 'restarting' || state.status === 'disconnected') {
      runtimeEpochs[connectionId] = (runtimeEpochs[connectionId] ?? 0) + 1;
    }

    delete connected[connectionId];
    const errors = { ...get().errors };
    if (state.status === 'error') errors[connectionId] = state.error.message;
    if (state.status === 'restarting') delete errors[connectionId];
    if (state.status === 'disconnected' && state.reason === 'idle' && state.idleTimeoutMS !== undefined) {
      idleDisconnects[connectionId] = {
        since: state.since ?? Date.now(),
        idleTimeoutMS: state.idleTimeoutMS,
      };
    } else {
      delete idleDisconnects[connectionId];
    }
    const databases = { ...get().databases };
    delete databases[connectionId];
    const collections = Object.fromEntries(
      Object.entries(get().collections).filter(([key]) => !key.startsWith(`${connectionId}:`)),
    );
    const collectionsLoading = Object.fromEntries(
      Object.entries(get().collectionsLoading).filter(([key]) => !key.startsWith(`${connectionId}:`)),
    );
    const expandedProfileIds = new Set(get().expandedProfileIds);
    expandedProfileIds.delete(connectionId);
    const expandedDatabaseIds = new Set(
      [...get().expandedDatabaseIds].filter((key) => !key.startsWith(`${connectionId}:`)),
    );
    set({
      connected,
      databases,
      collections,
      collectionsLoading,
      expandedProfileIds,
      expandedDatabaseIds,
      errors,
      idleDisconnects,
      runtimeEpochs,
    });
  },
}));
