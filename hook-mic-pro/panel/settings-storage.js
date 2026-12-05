const STORAGE_KEY = 'hookmic_settings';

export function readSettings(storage) {
  try {
    const settings = JSON.parse(storage.getItem(STORAGE_KEY) || '{}');
    return settings && typeof settings === 'object' && !Array.isArray(settings)
      ? settings
      : {};
  } catch {
    return {};
  }
}

export function mergeSettings(storage, patch) {
  const settings = { ...readSettings(storage), ...patch };
  storage.setItem(STORAGE_KEY, JSON.stringify(settings));
  return settings;
}
