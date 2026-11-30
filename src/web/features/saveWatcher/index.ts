import type { FeatureModule } from '../../app/feature.js';
import { SaveWatcherSection } from './SaveWatcherSection.js';

/**
 * The save watcher. Its keys and script generator are on the profile (`AccountUploadSection`, one API key for all
 * worlds); the world settings block (owner and admins) points there and lists the world's older upload tokens.
 */
export const saveWatcherFeature: FeatureModule = {
  id: 'saveWatcher',
  settingsSections: [{ id: 'save-watcher', order: 45, minRole: 'admin', Component: SaveWatcherSection }],
};
