export {};

declare global {
  interface Window {
    appetitoDesktop?: {
      /** Versao do aplicativo Appetito (app.getVersion()). */
      getAppVersion(): Promise<string>;
      /** Pede ao processo principal uma nova tentativa de conexao com o painel. */
      retryConnection(): void;
      /** Status da integracao iFood local (somente pagina local de status). */
      ifoodGetStatus(): Promise<unknown>;
      ifoodStartAuthorization(): Promise<unknown>;
      ifoodCompleteAuthorization(code: string): Promise<unknown>;
      ifoodSaveCredentials(clientId: string, clientSecret: string): Promise<unknown>;
      ifoodSaveNucleoToken(token: string): Promise<unknown>;
      ifoodCancellationReasons(orderId: string): Promise<unknown>;
      ifoodPerformAction(
        action: string,
        orderId: string,
        reasonCode?: string,
      ): Promise<unknown>;
    };
  }
}
