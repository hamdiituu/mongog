import { useState } from 'react';
import type { ConnectionProfile } from '../../../shared/domain/index.js';
import { useConnectionStore } from '../../stores/connections.js';
import { useWorkspaceStore } from '../../stores/workspace.js';
import { theme } from '../../theme.js';
import { MongoGBrand } from '../Brand/MongoGBrand.js';
import { LATEST_RELEASE } from '../../release-notes.js';
import { useSettingsStore } from '../../stores/settings.js';
import { orderCatalogEntries } from '../../catalog-order.js';
import { BsonSyntaxText } from '../Common/BsonSyntaxText.js';

const c = theme.colors;
const heading: React.CSSProperties = { fontSize: 13, fontWeight: 600, margin: '0 0 8px', color: c.textMuted };

const examples = [
  { title: 'Find documents', code: 'db.collection("orders").find({ status: "open" }).limit(20);' },
  { title: 'Aggregate data', code: 'db.collection("orders").aggregate([{ $group: { _id: "$status", count: { $sum: 1 } } }]);' },
  { title: 'Inspect the server', code: 'await db.command({ ping: 1 });' },
];

export function WelcomeView() {
  const profiles = useConnectionStore((state) => state.profiles);
  const connected = useConnectionStore((state) => state.connected);
  const connect = useConnectionStore((state) => state.connect);
  const openConnections = useWorkspaceStore((state) => state.openConnections);
  const openReleaseNotes = useWorkspaceStore((state) => state.openReleaseNotes);
  const openNote = useWorkspaceStore((state) => state.openNote);
  const openQuery = useWorkspaceStore((state) => state.openQuery);
  const createTab = useWorkspaceStore((state) => state.createTab);
  const updateTab = useWorkspaceStore((state) => state.updateTab);
  const databaseOrder = useSettingsStore((state) => state.settings.catalog.databaseOrder);
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const recent = [...profiles].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 6);

  // An example opens on a live connection when there is one; otherwise the tab asks for it.
  const exampleProfile = recent.find((profile) => connected[profile.id]);

  const openProfile = async (profile: ConnectionProfile) => {
    setOpeningId(profile.id);
    setError(null);
    try {
      if (!connected[profile.id]) await connect(profile.id);
      const databases = orderCatalogEntries(
        await window.mongog.query.listDatabases(profile.id),
        databaseOrder,
      );
      const database = profile.defaultDatabase
        ?? databases.find((item) => !['admin', 'config', 'local'].includes(item.name))?.name
        ?? 'test';
      const tabId = createTab('query', profile.id);
      updateTab(tabId, {
        title: `${profile.name} · ${database}`,
        database,
        editorContent: 'await db.command({ ping: 1 });\n',
      });
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setOpeningId(null);
    }
  };

  return (
    <div style={{ flex: 1, overflow: 'auto', background: c.app }}>
      <main style={{ width: 'min(920px, calc(100% - 56px))', margin: '0 auto', padding: '36px 0 40px' }}>
        <MongoGBrand size="hero" testId="welcome-mongog-brand" />
        <h1 style={{ fontSize: 20, lineHeight: 1.3, margin: '26px 0 14px', color: c.text }}>
          {recent.length === 0 ? 'Connect to your first MongoDB server' : 'Welcome back'}
        </h1>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 32 }}>
          <button type="button" className="btn btn-primary btn-large" onClick={() => openConnections({ mode: 'create' })}>New Connection</button>
          {recent.length > 0 && (
            <button type="button" className="btn btn-large" onClick={() => openConnections({ mode: 'list' })}>Open Connections</button>
          )}
          <button type="button" className="btn btn-large" onClick={openNote} title="Cmd/Ctrl+N">New note</button>
          <button type="button" className="btn btn-quiet btn-large" onClick={openReleaseNotes}>
            What’s New in {LATEST_RELEASE.version}
          </button>
        </div>

        {error && (
          <div role="alert" style={{ padding: '10px 12px', border: '1px solid var(--color-danger-border)', borderRadius: theme.radius, background: c.dangerSurface, color: c.danger, fontSize: 12, lineHeight: 1.5, overflowWrap: 'anywhere', marginBottom: 20 }}>
            {error}
          </div>
        )}

        {recent.length > 0 && (
          <section style={{ marginBottom: 32 }}>
            <h2 style={heading}>Recent connections</h2>
            <div style={{ borderTop: `1px solid ${c.border}` }}>
              {recent.map((profile) => {
                const isConnected = Boolean(connected[profile.id]);
                return (
                  <button
                    type="button"
                    key={profile.id}
                    className="row-button"
                    onClick={() => void openProfile(profile)}
                    disabled={openingId !== null}
                    title={isConnected ? 'Open a query on this connection' : 'Connect and open a query'}
                    style={{ borderBottom: `1px solid ${c.border}`, borderRadius: 0, padding: '11px 8px' }}
                  >
                    <span style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                      <span style={{ boxSizing: 'border-box', width: 10, height: 10, flexShrink: 0, borderRadius: '50%', border: `2px solid ${profile.color ?? c.success}`, background: isConnected ? profile.color ?? c.success : 'transparent' }} />
                      <strong style={{ fontSize: 13, maxWidth: '40%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{profile.name}</strong>
                      <span style={{ color: isConnected ? c.success : c.textMuted, fontSize: 12, flexShrink: 0 }}>
                        {openingId === profile.id ? 'Opening…' : isConnected ? 'Connected' : 'Not connected'}
                      </span>
                      <span style={{ flex: 1, color: c.textMuted, fontSize: 12, textAlign: 'right', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontFamily: 'var(--font-mono)' }}>
                        {profile.uriRedacted}{profile.defaultDatabase ? ` · ${profile.defaultDatabase}` : ''}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          </section>
        )}

        <section>
          <h2 style={heading}>Open an example query</h2>
          <div style={{ borderTop: `1px solid ${c.border}` }}>
            {examples.map((example) => (
              <button
                type="button"
                key={example.title}
                className="row-button"
                onClick={() => openQuery({
                  connectionId: exampleProfile?.id,
                  database: exampleProfile?.defaultDatabase ?? undefined,
                  title: example.title,
                  editorContent: `${example.code}\n`,
                })}
                style={{ display: 'flex', alignItems: 'baseline', gap: 16, borderBottom: `1px solid ${c.border}`, borderRadius: 0, padding: '10px 8px' }}
              >
                <span style={{ width: 120, flexShrink: 0, fontSize: 12 }}>{example.title}</span>
                <code style={{ minWidth: 0, color: 'var(--color-code-text)', fontFamily: 'var(--font-mono)', fontSize: 12, lineHeight: 1.5, overflowWrap: 'anywhere' }}><BsonSyntaxText text={example.code} /></code>
              </button>
            ))}
          </div>
        </section>
      </main>
    </div>
  );
}

function errorMessage(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error) return String(error.message);
  return String(error);
}
