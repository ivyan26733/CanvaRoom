import type { Metadata } from 'next';
import { Suspense } from 'react';
import { ConsentClient } from './consent-client';

export const metadata: Metadata = {
  title: 'Connect an AI app',
  robots: { index: false, follow: false },
};

export default function AuthorizePage() {
  return (
    <Suspense>
      <ConsentClient />
    </Suspense>
  );
}
