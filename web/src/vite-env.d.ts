/// <reference types="vite/client" />

declare global {
  interface Window {
    __UPI_DAEMON__?: {
      baseUrl: string;
      token: string;
      hostLabel?: string;
    };
  }
}

export {};
