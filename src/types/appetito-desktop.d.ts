export {};

declare global {
  interface Window {
    appetitoDesktop?: {
      /** Versao do aplicativo Appetito (app.getVersion()). */
      getAppVersion(): Promise<string>;
      /** Pede ao processo principal uma nova tentativa de conexao com o painel. */
      retryConnection(): void;
    };
  }
}
