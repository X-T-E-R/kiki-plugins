import type { JSX } from 'react';

export interface AppProps {
  readonly firstName: string;
  readonly lastName: string;
}

export function App({ firstName, lastName }: AppProps): JSX.Element {
  const fullName = `${firstName} ${lastName}`.trim();
  return (
    <main>
      <h1>{fullName}</h1>
    </main>
  );
}
