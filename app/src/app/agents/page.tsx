import { Suspense } from 'react';
import { AgentsRoute } from './agents-route';
import { ModulePageGate } from '@/lib/plugin-host/module-page-gate';

export const dynamic = 'force-dynamic';

export default function AgentsPage() {
  // Suspense required: the route reads `?view=` through useSearchParams for
  // the list/graph switch and for old Projects links.
  return (
    <ModulePageGate>
      <Suspense fallback={null}>
        <AgentsRoute />
      </Suspense>
    </ModulePageGate>
  );
}
