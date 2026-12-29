"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { ChevronLeft } from "lucide-react";
import { Suspense } from "react";
import { AppShell, ErrorNotice, PageHeader, PageSkeleton } from "@/components/layout/AppShell";
import { LibraryBrowser } from "@/components/media/LibraryBrowser";
import { useAsync } from "@/components/media/useAsync";
import { getUserViews } from "@/lib/jellyfin/client";

export default function LibraryDetailPage() {
  return (
    <AppShell active="library">
      <Suspense fallback={<PageSkeleton />}>
        <LibraryDetail />
      </Suspense>
    </AppShell>
  );
}

function LibraryDetail() {
  const { id } = useParams<{ id: string }>();
  const { data: views, error, reload } = useAsync("views", getUserViews);

  if (!views) return error ? <ErrorNotice message={error} onRetry={reload} /> : <PageSkeleton />;
  const library = views.find((view) => view.Id === id);

  return (
    <>
      <PageHeader title={library?.Name ?? "Kütüphane bulunamadı"}>
        <Link href="/library" className="flex items-center gap-1 text-sm font-medium text-accent-soft">
          <ChevronLeft className="size-4" />
          Tüm kütüphaneler
        </Link>
      </PageHeader>
      {library && <LibraryBrowser key={library.Id} library={library} />}
    </>
  );
}
