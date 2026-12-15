import * as Effect from "effect/Effect";

export const makeNukoFirstCatalog = () => {
  let read: object | undefined;
  let checked: object | undefined;
  return {
    read: (server: object) =>
      Effect.sync(() => {
        read = server;
      }),
    mark: <P extends { readonly modelsIncomplete?: boolean }>(provider: P) =>
      Effect.sync(() => {
        const fromNewServer = read !== checked;
        checked = read;
        return fromNewServer ? { ...provider, modelsIncomplete: true } : provider;
      }),
  };
};
