import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

vi.mock('@/hooks/use-toast', () => ({ useToast: () => ({ toast: () => {} }) }));

import {
  CAL_SETUP_SECTION_ID,
  CAL_SETUP_COLLAPSE_MIGRATION_KEY,
  SETTINGS_COLLAPSE_MIGRATION_V2_KEY,
  DEFAULT_COLLAPSED_SECTIONS,
  seedCalSetupDefaultCollapsed,
  applySectionToggle,
  CalSetupCardShell,
  CalSetupPanel,
} from '@/components/cal-setup-panel';

const COLLAPSED_KEY = 'notary-settings-collapsed';
const BODY_MARKER = 'cal-body-marker';

class LocalStorageStub {
  private store = new Map<string, string>();
  getItem(key: string): string | null {
    return this.store.has(key) ? (this.store.get(key) as string) : null;
  }
  setItem(key: string, value: string): void {
    this.store.set(key, String(value));
  }
  removeItem(key: string): void {
    this.store.delete(key);
  }
  clear(): void {
    this.store.clear();
  }
}

function readStored(): string[] {
  const raw = localStorage.getItem(COLLAPSED_KEY);
  return raw ? (JSON.parse(raw) as string[]) : [];
}

function renderShell(collapsed?: boolean, withToggle = true): string {
  const props: Record<string, unknown> = {};
  if (collapsed !== undefined) props.collapsed = collapsed;
  if (withToggle) props.onToggleCollapse = () => {};
  return renderToStaticMarkup(
    createElement(
      CalSetupCardShell,
      props,
      createElement('div', { 'data-testid': 'cal-body' }, BODY_MARKER),
    ),
  );
}

beforeEach(() => {
  vi.stubGlobal('localStorage', new LocalStorageStub());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Cal setup card default-collapsed seeding (one-time migration)', () => {
  it('seeds the default-collapsed layout on first visit on a Cal host', () => {
    const ids = seedCalSetupDefaultCollapsed(true);
    expect(ids).toEqual(DEFAULT_COLLAPSED_SECTIONS);
    expect(readStored()).toEqual(DEFAULT_COLLAPSED_SECTIONS);
    expect(localStorage.getItem(SETTINGS_COLLAPSE_MIGRATION_V2_KEY)).toBe('1');
    expect(localStorage.getItem(CAL_SETUP_COLLAPSE_MIGRATION_KEY)).toBe('1');
  });

  it('keeps the core working sections open — data-integrity, backup-restore, notary-profile are never seeded', () => {
    const ids = seedCalSetupDefaultCollapsed(true);
    expect(ids).not.toContain('data-integrity');
    expect(ids).not.toContain('backup-restore');
    expect(ids).not.toContain('notary-profile');
  });

  it('runs only once — after the migration flag is set, later loads keep user state', () => {
    seedCalSetupDefaultCollapsed(true);
    // User re-expands the card on a later visit
    localStorage.setItem(COLLAPSED_KEY, JSON.stringify([]));
    const ids = seedCalSetupDefaultCollapsed(true);
    expect(ids).not.toContain(CAL_SETUP_SECTION_ID);
  });

  it('does not seed or set the migration flag when calHost is false', () => {
    const ids = seedCalSetupDefaultCollapsed(false);
    expect(ids).toEqual([]);
    expect(localStorage.getItem(SETTINGS_COLLAPSE_MIGRATION_V2_KEY)).toBeNull();
    expect(localStorage.getItem(CAL_SETUP_COLLAPSE_MIGRATION_KEY)).toBeNull();
    expect(localStorage.getItem(COLLAPSED_KEY)).toBeNull();
  });

  it('preserves other already-collapsed section ids', () => {
    localStorage.setItem(COLLAPSED_KEY, JSON.stringify(['data-integrity']));
    const ids = seedCalSetupDefaultCollapsed(true);
    expect(ids).toEqual(['data-integrity', ...DEFAULT_COLLAPSED_SECTIONS]);
  });
});

describe('collapse toggle persistence', () => {
  it('applySectionToggle adds then removes the id', () => {
    expect(applySectionToggle([], CAL_SETUP_SECTION_ID)).toEqual([CAL_SETUP_SECTION_ID]);
    expect(applySectionToggle([CAL_SETUP_SECTION_ID], CAL_SETUP_SECTION_ID)).toEqual([]);
    expect(applySectionToggle(['data-integrity'], CAL_SETUP_SECTION_ID)).toEqual([
      'data-integrity',
      CAL_SETUP_SECTION_ID,
    ]);
  });

  it('toggling persists the change to localStorage', () => {
    seedCalSetupDefaultCollapsed(true);
    expect(readStored()).toContain(CAL_SETUP_SECTION_ID);

    // Expand (same flow as settings.tsx toggleSection)
    localStorage.setItem(
      COLLAPSED_KEY,
      JSON.stringify(applySectionToggle(readStored(), CAL_SETUP_SECTION_ID)),
    );
    expect(readStored()).not.toContain(CAL_SETUP_SECTION_ID);

    // Collapse again
    localStorage.setItem(
      COLLAPSED_KEY,
      JSON.stringify(applySectionToggle(readStored(), CAL_SETUP_SECTION_ID)),
    );
    expect(readStored()).toContain(CAL_SETUP_SECTION_ID);
  });
});

describe('CalSetupCardShell collapse rendering', () => {
  it('renders header-only when collapsed (no body, no description, down chevron)', () => {
    const html = renderShell(true);
    expect(html).toContain('Cal scheduling setup');
    expect(html).toContain('cal-setup-card-header');
    expect(html).toContain('button-cal-setup-collapse');
    expect(html).toContain('lucide-chevron-down');
    expect(html).not.toContain(BODY_MARKER);
    expect(html).not.toContain('Your account token is created automatically');
    expect(html).not.toContain('lucide-chevron-up');
  });

  it('renders title, description and body when expanded (up chevron)', () => {
    const html = renderShell(false);
    expect(html).toContain('Cal scheduling setup');
    expect(html).toContain('Your account token is created automatically');
    expect(html).toContain(BODY_MARKER);
    expect(html).toContain('lucide-chevron-up');
    expect(html).not.toContain('lucide-chevron-down');
  });

  it('keeps legacy behavior when collapse props are absent (always-expanded, no chevron)', () => {
    const html = renderShell(undefined, false);
    expect(html).toContain('Cal scheduling setup');
    expect(html).toContain(BODY_MARKER);
    expect(html).not.toContain('button-cal-setup-collapse');
    expect(html).not.toContain('lucide-chevron');
  });
});

describe('CalSetupPanel props plumbing', () => {
  it('accepts collapse props and still renders its loading card in SSR without throwing', () => {
    // Node test env has no window; the panel builds shareable URLs from
    // window.location.origin at render time (publicOriginPath).
    const g = globalThis as unknown as { window?: unknown };
    if (!g.window) {
      g.window = { location: { origin: 'https://beta.notarylog.net' } };
    }
    const html = renderToStaticMarkup(
      createElement(CalSetupPanel, {
        onTokenChange: () => {},
        collapsed: true,
        onToggleCollapse: () => {},
      }),
    );
    expect(html).toContain('Setting up your account');
  });
});
