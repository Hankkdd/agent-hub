import { useEffect, useRef, useState } from "react";
import type { FolderListing } from "@agent-hub/shared";
import { t } from "@/i18n";
import { client } from "@/lib/client";
import { Button } from "@/components/ui/button";

export function FolderBrowser({ onSelect }: { onSelect: (path: string) => void }) {
  const [open, setOpen] = useState(false);
  const [listing, setListing] = useState<FolderListing | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const generation = useRef(0);
  const heading = useRef<HTMLParagraphElement>(null);
  const requestedPath = useRef<string | undefined>(undefined);
  const toggle = useRef<HTMLButtonElement>(null);
  useEffect(() => () => { generation.current++; }, []);
  const navigate = (path?: string) => {
    heading.current?.focus();
    requestedPath.current = path;
    const request = ++generation.current;
    setLoading(true); setError(false);
    void client.browseFolders(path).then((result) => {
      if (request === generation.current) setListing(result);
    }, () => { if (request === generation.current) setError(true); }).finally(() => {
      if (request === generation.current) setLoading(false);
    });
  };
  return <div className="grid gap-2 min-w-0">
    <Button ref={toggle} type="button" variant="outline" onClick={() => {
      if (open) { generation.current++; setOpen(false); setListing(null); }
      else { setOpen(true); navigate(); }
    }}>{t(open ? "folder.close" : "folder.open")}</Button>
    {open && <section aria-label={t("folder.title")} className="grid gap-2 rounded-md border p-2 min-w-0">
      <p ref={heading} tabIndex={-1} className="text-sm font-medium focus-visible:outline">{t("folder.title")}</p>
      {listing && <>
        <p aria-live="polite" className="break-all text-sm">{t("folder.path")}: {listing.path}</p>
        <p className="text-sm">{t(listing.isGitRoot ? "folder.gitRoot" : "folder.notGitRoot")}</p>
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" disabled={!listing.parent} onClick={() => navigate(listing.parent ?? undefined)}>{t("folder.up")}</Button>
          <Button type="button" disabled={!listing.isGitRoot || loading || error} onClick={() => { onSelect(listing.path); generation.current++; setOpen(false); setListing(null); toggle.current?.focus(); }}>{t("folder.select")}</Button>
        </div>
      </>}
      {loading && <p role="status">{t("folder.loading")}</p>}
      {error && <div role="alert"><p>{t("folder.error")}</p><Button type="button" variant="outline" onClick={() => navigate(requestedPath.current)}>{t("folder.retry")}</Button></div>}
      {!loading && !error && listing && <>
        {listing.directories.length === 0 && <p>{t("folder.empty")}</p>}
        <ul className="max-h-48 overflow-y-auto">{listing.directories.map(name => <li key={name}><button type="button" className="w-full break-all rounded p-1 text-left hover:bg-muted focus-visible:outline" onClick={() => navigate(`${listing.path === "/" ? "" : listing.path}/${name}`)}>{name}</button></li>)}</ul>
        {listing.truncated && <p role="status">{t("folder.truncated")}</p>}
      </>}
    </section>}
  </div>;
}
