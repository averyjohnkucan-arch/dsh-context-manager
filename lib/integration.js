/**
 * Coordinate isolated Web preset compactors (`preset-standard`, `preset-ptc`,
 * `preset-minimal`, `preset-cordis`, and any custom/future presets):
 * 1. Force `auto: false` on every `@deepseek-ai/dsh-compaction-basic` fiber via
 *    Cordis `internal/config` so stock automatic compaction never competes.
 * 2. Delegate `compactIfNeeded`, `compactNow` (`/compact`), and `compactRegion`
 *    on every live preset `CompactionEngine` instance to our host engine,
 *    restoring originals cleanly on teardown.
 */
export async function coordinateCompactors(ctx, engine, BasicCompactionEngineCtor) {
  const isNative = (fiber) =>
    (BasicCompactionEngineCtor && fiber?.runtime?.callback === BasicCompactionEngineCtor) ||
    fiber?.entry?.options?.name === '@deepseek-ai/dsh-compaction-basic';

  const managed = new Set();
  const savedConfigs = new Map();
  const delegated = new Map();

  const attachDelegation = (instance) => {
    if (!instance || instance === engine || delegated.has(instance)) return;
    const originals = {
      compactIfNeeded: instance.compactIfNeeded,
      compactNow: instance.compactNow,
      compactRegion: instance.compactRegion,
    };
    delegated.set(instance, originals);
    instance.compactIfNeeded = (...args) => engine.compactIfNeeded(...args);
    instance.compactNow = (...args) => engine.compactNow(...args);
    instance.compactRegion = (...args) => engine.compactRegion(...args);
  };

  const scanReflectStore = () => {
    const store = ctx.reflect?.store;
    if (!store) return;
    const live = new Set();
    for (const sym of Object.getOwnPropertySymbols(store)) {
      const impl = store[sym];
      if (!impl || impl.name !== 'compaction' || impl.value === engine) continue;
      live.add(impl.value);
      attachDelegation(impl.value);
    }
    for (const instance of [...delegated.keys()]) {
      if (!live.has(instance)) delegated.delete(instance);
    }
  };

  const removeConfigHook = ctx.on(
    'internal/config',
    function (candidate, next) {
      const config = next();
      const fiber = candidate?.runtime ? candidate : this;
      if (!isNative(fiber)) return config;
      managed.add(fiber);
      return { ...config, auto: false };
    },
    { global: true },
  );

  const removeServiceHook = ctx.on(
    'internal/service',
    (name) => {
      if (name === 'compaction') scanReflectStore();
    },
    { global: true },
  );

  if (ctx.registry) {
    for (const runtime of ctx.registry.values()) {
      for (const fiber of runtime.fibers || []) {
        if (isNative(fiber)) managed.add(fiber);
      }
    }
  }

  const applyFiberConfig = async (fibers, forceAutoFalse) => {
    for (const fiber of fibers) {
      if (fiber.uid === null) continue;
      if (forceAutoFalse && !savedConfigs.has(fiber)) {
        savedConfigs.set(fiber, fiber.config);
      }
      if (typeof fiber.update === 'function') {
        const nextConfig = forceAutoFalse
          ? { ...(fiber.config ?? {}), auto: false }
          : (savedConfigs.get(fiber) ?? fiber.config);
        await fiber.update(nextConfig, true);
      } else if (typeof fiber.restart === 'function') {
        await fiber.restart();
      }
    }
  };

  try {
    await applyFiberConfig([...managed], true);
    scanReflectStore();
  } catch (error) {
    removeConfigHook();
    removeServiceHook();
    await applyFiberConfig([...managed], false);
    throw error;
  }

  return {
    status() {
      scanReflectStore();
      const live = [...managed].filter((fiber) => fiber.uid !== null);
      return {
        managedPresetCompactors: live.length,
        conflictingAutomaticCompactors: live.filter(
          (fiber) => (fiber.effectiveConfig ?? fiber.config)?.auto !== false,
        ).length,
        delegatedManualCompactors: delegated.size,
      };
    },
    async dispose() {
      removeConfigHook();
      removeServiceHook();
      for (const [instance, originals] of delegated.entries()) {
        instance.compactIfNeeded = originals.compactIfNeeded;
        instance.compactNow = originals.compactNow;
        instance.compactRegion = originals.compactRegion;
      }
      delegated.clear();
      await applyFiberConfig([...managed], false);
      savedConfigs.clear();
      managed.clear();
    },
  };
}
