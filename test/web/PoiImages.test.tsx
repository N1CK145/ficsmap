import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import L from 'leaflet';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { MapContainer } from 'react-leaflet';
import { MemoryRouter, useLocation } from 'react-router';
import type { MeDto, WorldDto } from '../../src/shared/api.js';
import { indexDataset, type Dataset } from '../../src/shared/dataset.js';
import type { PoiImageIndex } from '../../src/shared/poiImages.js';
import type { WorldCtx } from '../../src/web/app/feature.js';
import { FeaturesProvider } from '../../src/web/app/FeaturesContext.js';
import { initI18n } from '../../src/web/app/i18n/index.js';
import { useUiStore } from '../../src/web/app/store.js';
import type { ToastInput } from '../../src/web/components/Toast.js';
import { CaveInfo } from '../../src/web/features/caves/CaveInfo.js';
import { CaveLinkOpener } from '../../src/web/features/caves/caveLink.js';
import { useCaveViewer } from '../../src/web/features/caves/caveModels.js';
import { useCaveLayer } from '../../src/web/features/caves/useCaves.js';
import { itemPanelFeature } from '../../src/web/features/itemPanel/index.js';
import { ItemPanel } from '../../src/web/features/itemPanel/ItemPanel.js';
import { poiImagesFeature } from '../../src/web/features/poiImages/index.js';
import { useMapFit } from '../../src/web/features/search/fit.js';
import { stubFetch, type StubRoute } from './fetchStub.js';

const W = '6f1c2b0e-8a43-4f5e-9d1b-2c3d4e5f6a7b';
const ME: MeDto = { id: 1, displayName: 'Nick', avatarUrl: null, email: null, datasetVersion: 'test' };
const WORLD: WorldDto = {
  id: W, name: 'Alpha', role: 'owner', rev: 1, datasetVersion: 'test', owner: { id: 1, displayName: 'Nick' }, members: [], lastImport: null,
};
const BOUNDS = { minX: 0, minY: 0, maxX: 100_000, maxY: 100_000 };
const DS: Dataset = {
  version: 'test', build: 1, bounds: BOUNDS, mapId: 'm', podRequirementsKnown: true,
  biomes: [{ id: 'grass-fields', name: { en: 'Grass Fields', de: 'Grasfelder' } }],
  items: [
    ['S1', 'somersloop', 1000, 1000, 0, 0, 12],
    ['S2', 'somersloop', 5000, 5000, 0, 0, 13],
  ],
  aliases: {},
};
const INDEX: PoiImageIndex = {
  S1: { small: { file: 'S1.small.webp', w: 960, h: 540 }, large: { file: 'S1.large.webp', w: 1600, h: 900 }, hash: 'aaaaaaaaaaaa', source: 'auto' },
  'cave-001-entrance-2': { small: { file: 'cave-001-entrance-2.small.webp', w: 960, h: 540 }, large: { file: 'cave-001-entrance-2.large.webp', w: 2560, h: 1440 }, hash: 'bbbbbbbbbbbb', source: 'manual' },
};
const GEOJSON = {
  type: 'FeatureCollection',
  features: [
    { type: 'Feature', properties: { kind: 'cave', id: 'cave-001', n: 4 }, geometry: { type: 'Polygon', coordinates: [[[0, 0], [2000, 0], [2000, 2000], [0, 2000], [0, 0]]] } },
    { type: 'Feature', properties: { kind: 'entrance', cave: 'cave-001', z: 0 }, geometry: { type: 'Point', coordinates: [1000, 0] } },
    { type: 'Feature', properties: { kind: 'entrance', cave: 'cave-001', z: 0 }, geometry: { type: 'Point', coordinates: [2000, 1000] } },
  ],
};

function setup(routes: Record<string, StubRoute> = { 'GET /data/test/poi-images/index.json': { body: INDEX } }) {
  const stub = stubFetch({ 'GET /data/test/caves.geojson': { body: GEOJSON }, ...routes });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const toasts: ToastInput[] = [];
  const ctx: WorldCtx = {
    worldId: W, world: WORLD, me: ME, index: indexDataset(DS), queryClient: client,
    navigate: () => {}, toast: { show: t => { toasts.push(t); } },
  };
  const wrap = (ui: ReactNode, path = `/w/${W}`) => render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <FeaturesProvider features={[itemPanelFeature, poiImagesFeature]}>{ui}</FeaturesProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { ...stub, ctx, wrap, toasts };
}

const inMap = (ui: ReactNode) => (
  <MapContainer crs={L.CRS.Simple} center={[-128, 128]} zoom={1} style={{ width: 400, height: 400 }}>{createPortal(ui, document.body)}</MapContainer>
);

beforeAll(() => { initI18n(['en']); });
beforeEach(() => {
  useUiStore.getState().enterWorld(W);
  useCaveLayer.setState({ visible: true });
  useCaveViewer.setState({ popup: null, viewing: null });
});
afterEach(() => vi.unstubAllGlobals());

describe('item panel picture', () => {
  it('shows the picture first, lazily, with a cache-safe URL, alt text and the credit', async () => {
    const { ctx, wrap } = setup();
    useUiStore.getState().select('S1');
    wrap(<ItemPanel ctx={ctx} />);
    const img = await screen.findByAltText('In-game picture: Somersloop, Grass Fields 12');
    expect(img).toHaveAttribute('src', '/data/test/poi-images/S1.small.webp?v=aaaaaaaaaaaa');
    expect(img).toHaveAttribute('loading', 'lazy');
    expect(img).toHaveAttribute('width', '960');
    expect(img).toHaveAttribute('height', '540');
    // The large file is not requested before the picture is opened.
    expect(document.querySelector('img[src*="large"]')).toBeNull();
    expect(screen.getByText('Screenshot: Satisfactory © Coffee Stain Studios')).toBeInTheDocument();
    // The first section, above "Nearby".
    const picture = screen.getByTestId('item-picture');
    const nearby = screen.getByRole('heading', { name: /Nearby/ });
    expect(picture.compareDocumentPosition(nearby) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('loads no picture while nothing is selected', async () => {
    const { ctx, wrap, calls } = setup();
    useUiStore.getState().select(null);
    wrap(<ItemPanel ctx={ctx} />);
    await new Promise(r => setTimeout(r, 50));
    expect(document.querySelectorAll('img')).toHaveLength(0);
    expect(calls.every(c => !c.path.endsWith('.webp'))).toBe(true);
  });

  it('shows nothing for an item without a picture or a dataset without pictures', async () => {
    const { ctx, wrap, calls } = setup();
    useUiStore.getState().select('S2');
    wrap(<ItemPanel ctx={ctx} />);
    await waitFor(() => expect(calls.map(c => c.path)).toContain('/data/test/poi-images/index.json'));
    expect(screen.queryByTestId('item-picture')).toBeNull();
  });

  it('a dataset without the part (404) shows no picture', async () => {
    const { ctx, wrap, calls } = setup({});
    useUiStore.getState().select('S1');
    wrap(<ItemPanel ctx={ctx} />);
    await waitFor(() => expect(calls.map(c => c.path)).toContain('/data/test/poi-images/index.json'));
    expect(screen.queryByTestId('item-picture')).toBeNull();
    expect(screen.getByRole('complementary', { name: 'Item details' })).toBeInTheDocument();
  });

  it('enlarges on a click; "Report picture" there sends reason and comment and confirms in a toast', async () => {
    const { ctx, wrap, calls, toasts } = setup({
      'GET /data/test/poi-images/index.json': { body: INDEX },
      [`POST /api/worlds/${W}/poi-image-reports`]: { status: 201, body: { id: 1, duplicate: false } },
    });
    useUiStore.getState().select('S1');
    wrap(<ItemPanel ctx={ctx} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Enlarge picture: Somersloop, Grass Fields\u00a012' }));
    const dialog = screen.getByRole('dialog', { name: 'Somersloop, Grass Fields\u00a012' });
    const large = within(dialog).getByRole('img');
    expect(large).toHaveAttribute('src', '/data/test/poi-images/S1.large.webp?v=aaaaaaaaaaaa');
    expect([large.getAttribute('width'), large.getAttribute('height')]).toEqual(['1600', '900']);
    // While it loads, the small file (already loaded) shows behind it.
    expect(large.style.backgroundImage).toContain('S1.small.webp');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Report picture' }));
    const form = screen.getByRole('dialog', { name: 'Report picture' });
    const send = within(form).getByRole('button', { name: 'Send report' });
    expect(send).toBeDisabled();
    await userEvent.click(within(form).getByRole('radio', { name: 'Object not visible' }));
    await userEvent.type(within(form).getByRole('textbox', { name: 'Comment (optional)' }), '  behind the rock ');
    expect(within(form).getByText('18 / 500')).toBeInTheDocument();
    await userEvent.click(send);
    await waitFor(() => expect(toasts).toEqual([{ message: 'Thanks, the picture is reported.' }]));
    expect(calls.find(c => c.method === 'POST')!.body).toEqual({ poiId: 'S1', hash: 'aaaaaaaaaaaa', reason: 'not_visible', comment: 'behind the rock' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('the panel\'s own button opens the form directly; a repeat and errors say so', async () => {
    let reply: { status: number; body: unknown } = { status: 200, body: { id: 1, duplicate: true } };
    const { ctx, wrap, toasts } = setup({
      'GET /data/test/poi-images/index.json': { body: INDEX },
      [`POST /api/worlds/${W}/poi-image-reports`]: () => reply,
    });
    useUiStore.getState().select('S1');
    wrap(<ItemPanel ctx={ctx} />);
    const panelButton = within(await screen.findByTestId('item-picture')).getByRole('button', { name: 'Report picture' });
    await userEvent.click(panelButton);
    let form = screen.getByRole('dialog', { name: 'Report picture' });
    await userEvent.click(within(form).getByRole('radio', { name: 'Wrong object' }));
    await userEvent.click(within(form).getByRole('button', { name: 'Send report' }));
    await waitFor(() => expect(toasts).toEqual([{ message: 'You have reported this picture already.' }]));

    reply = { status: 429, body: { error: 'rate_limited', message: 'Too many requests' } };
    await userEvent.click(panelButton);
    form = screen.getByRole('dialog', { name: 'Report picture' });
    await userEvent.click(within(form).getByRole('radio', { name: 'Something else' }));
    await userEvent.click(within(form).getByRole('button', { name: 'Send report' }));
    expect(await within(form).findByRole('alert')).toHaveTextContent('Too many reports. Please try again later.');

    reply = { status: 404, body: { error: 'not_found', message: 'No such picture' } };
    await userEvent.click(within(form).getByRole('button', { name: 'Send report' }));
    expect(await within(form).findByRole('alert')).toHaveTextContent('This picture has changed in the meantime.');
    await userEvent.click(within(form).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('cave entrance pictures', () => {
  it('the cave box shows the pictures of its entrances, numbered in file order', async () => {
    const { ctx, wrap } = setup();
    useCaveViewer.setState({ popup: { id: 'cave-001', lat: -2, lng: 2 } });
    wrap(inMap(<CaveInfo ctx={ctx} />));
    const list = await screen.findByRole('list', { name: 'Pictures of the entrances' });
    const img = within(list).getByAltText('In-game picture: Cave 4, entrance 2');
    expect(img).toHaveAttribute('src', '/data/test/poi-images/cave-001-entrance-2.small.webp?v=bbbbbbbbbbbb');
    expect(list.querySelectorAll('img')).toHaveLength(1);
    expect(within(list).getByText('Entrance 2')).toBeInTheDocument();
    await userEvent.click(within(list).getByRole('button', { name: 'Enlarge picture: Cave 4, entrance 2' }));
    const dialog = screen.getByRole('dialog', { name: 'Cave 4, entrance 2' });
    expect(within(dialog).getByRole('button', { name: 'Report picture' })).toBeInTheDocument();
    // Esc closes the dialog, not the cave box behind it.
    await userEvent.keyboard('{Escape}');
    expect(useCaveViewer.getState().popup).not.toBeNull();
  });

  it('shows nothing without entrance pictures', async () => {
    const { ctx, wrap } = setup({});
    useCaveViewer.setState({ popup: { id: 'cave-001', lat: -2, lng: 2 } });
    wrap(inMap(<CaveInfo ctx={ctx} />));
    await screen.findByText('0 items · 2 entrances');
    expect(screen.queryByTestId('entrance-pictures')).toBeNull();
  });
});

describe('cave links', () => {
  function Location() {
    return <span data-testid="location">{useLocation().search}</span>;
  }

  it('?cave= turns the cave layer on, fits the map to the cave, opens its box and drops the parameter', async () => {
    const { ctx, wrap } = setup();
    useCaveLayer.setState({ visible: false });
    act(() => { useUiStore.getState().setMainView('list'); });
    wrap(<><CaveLinkOpener ctx={ctx} /><Location /></>, `/w/${W}?cave=cave-001`);
    await waitFor(() => expect(useCaveViewer.getState().popup?.id).toBe('cave-001'));
    expect(useCaveLayer.getState().visible).toBe(true);
    expect(useUiStore.getState().mainView).toBe('map');
    expect(useMapFit.getState().request).not.toBeNull();
    expect(screen.getByTestId('location')).toHaveTextContent(/^$/);
  });

  it('an unknown cave gets a toast', async () => {
    const { ctx, wrap, toasts } = setup();
    wrap(<CaveLinkOpener ctx={ctx} />, `/w/${W}?cave=cave-404`);
    await waitFor(() => expect(toasts).toEqual([{ message: 'The linked cave is not on this map.' }]));
    expect(useCaveViewer.getState().popup).toBeNull();
  });
});
