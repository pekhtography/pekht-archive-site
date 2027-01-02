"use client";

import { useEffect, useRef, useState } from "react";
import type { CollectionEntry } from "astro:content";
import type { portfolioConfig } from "@/lib/types";
import { sitePath } from "@/lib/site-url";

type PortfolioItem = portfolioConfig & { heroImage: string };
type JournalItem = CollectionEntry<"blog"> & { previewImage: string };
type ArchiveItem = CollectionEntry<"archive">;

type Selection = {
  portfolio: PortfolioItem | null;
  journal: JournalItem | null;
  archive: ArchiveItem | null;
};

function pickRandom<T>(items: T[]): T | null {
  if (items.length === 0) return null;
  return items[Math.floor(Math.random() * items.length)];
}

/**
 * Existing two-line excerpt used by PORTFOLIO.
 * Keep its presentation and behavior unchanged.
 */
function WordSafeExcerpt({ text }: { text: string }) {
  const paragraphRef = useRef<HTMLParagraphElement>(null);
  const [visibleText, setVisibleText] = useState(text);

  useEffect(() => {
    const paragraph = paragraphRef.current;
    if (!paragraph) return;

    const updateExcerpt = () => {
      const width = paragraph.clientWidth;
      if (!width) return;

      const words = text.trim().split(/\s+/u).filter(Boolean);
      if (words.length === 0) {
        setVisibleText("");
        return;
      }

      const probe = paragraph.cloneNode(false) as HTMLParagraphElement;
      probe.textContent = "";
      Object.assign(probe.style, {
        position: "absolute",
        left: "-100000px",
        top: "0",
        display: "block",
        visibility: "hidden",
        pointerEvents: "none",
        width: `${width}px`,
        height: "auto",
        maxHeight: "none",
        overflow: "visible",
        WebkitLineClamp: "unset",
        WebkitBoxOrient: "initial",
      });
      document.body.appendChild(probe);

      const maxHeight = 40;
      const fits = (candidate: string) => {
        probe.textContent = candidate;
        return probe.scrollHeight <= maxHeight + 1;
      };

      if (fits(text.trim())) {
        setVisibleText(text.trim());
      } else {
        let low = 1;
        let high = words.length;
        let best = "";

        while (low <= high) {
          const middle = Math.floor((low + high) / 2);
          const candidate = `${words.slice(0, middle).join(" ")}…`;
          if (fits(candidate)) {
            best = candidate;
            low = middle + 1;
          } else {
            high = middle - 1;
          }
        }

        setVisibleText(best || `${words[0]}…`);
      }

      probe.remove();
    };

    updateExcerpt();

    const observer = new ResizeObserver(updateExcerpt);
    observer.observe(paragraph);
    return () => observer.disconnect();
  }, [text]);

  return (
    <p
      ref={paragraphRef}
      className="mt-1 h-10 max-h-10 overflow-hidden text-sm leading-5 text-muted-foreground [word-break:normal] [overflow-wrap:normal] [hyphens:none]"
    >
      {visibleText}
    </p>
  );
}

/**
 * JOURNAL and ARCHIVE use one continuous source text:
 * its first complete line is styled like the former card title, and the
 * continuation keeps the existing excerpt typography. Each line is measured
 * independently so truncation can only happen after a complete word.
 */
function LeadLineExcerpt({ text, continuationLines = 1 }: { text: string; continuationLines?: 1 | 2 }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const leadProbeRef = useRef<HTMLSpanElement>(null);
  const continuationProbeRef = useRef<HTMLSpanElement>(null);
  const [lead, setLead] = useState("");
  const [continuation, setContinuation] = useState("");
  const [hasMore, setHasMore] = useState(false);

  useEffect(() => {
    const container = containerRef.current;
    const leadProbe = leadProbeRef.current;
    const continuationProbe = continuationProbeRef.current;
    if (!container || !leadProbe || !continuationProbe) return;

    const updateExcerpt = () => {
      const width = container.clientWidth;
      if (!width) return;

      const words = text.trim().split(/\s+/u).filter(Boolean);
      if (words.length === 0) {
        setLead("");
        setContinuation("");
        setHasMore(false);
        return;
      }

      const prepareProbe = (probe: HTMLSpanElement) => {
        Object.assign(probe.style, {
          position: "absolute",
          left: "-100000px",
          top: "0",
          display: "inline-block",
          width: "max-content",
          maxWidth: "none",
          whiteSpace: "nowrap",
          visibility: "hidden",
          pointerEvents: "none",
        });
      };

      prepareProbe(leadProbe);
      prepareProbe(continuationProbe);
      Object.assign(continuationProbe.style, {
        display: "block",
        width: `${width}px`,
        maxWidth: `${width}px`,
        whiteSpace: "normal",
        lineHeight: "20px",
        height: "auto",
        maxHeight: "none",
        overflow: "visible",
        overflowWrap: "normal",
        wordBreak: "normal",
      });

      const fits = (probe: HTMLSpanElement, candidate: string) => {
        probe.textContent = candidate;
        return probe.getBoundingClientRect().width <= width + 0.5;
      };
      const fitsContinuation = (candidate: string) => {
        continuationProbe.textContent = candidate;
        return continuationProbe.scrollHeight <= continuationLines * 20 + 1;
      };

      let leadCount = 0;
      for (let count = 1; count <= words.length; count += 1) {
        if (!fits(leadProbe, words.slice(0, count).join(" "))) break;
        leadCount = count;
      }

      // Never split a word. A single unusually long first token is still
      // displayed intact rather than being shortened character by character.
      if (leadCount === 0) leadCount = 1;

      const nextLead = words.slice(0, leadCount).join(" ");
      const remainingWords = words.slice(leadCount);
      let nextContinuation = "";
      let nextHasMore = false;

      if (remainingWords.length > 0) {
        let continuationCount = 0;
        for (let count = 1; count <= remainingWords.length; count += 1) {
          const candidate = remainingWords.slice(0, count).join(" ");
          if (!fitsContinuation(candidate)) break;
          continuationCount = count;
        }

        // The continuation may occupy two full lines. Reserve the ellipsis
        // inside those same two lines whenever the source text is truncated.
        if (continuationCount < remainingWords.length) {
          while (
            continuationCount > 0 &&
            !fitsContinuation(
              `${remainingWords.slice(0, continuationCount).join(" ")}…`,
            )
          ) {
            continuationCount -= 1;
          }
          nextHasMore = true;
        }

        if (continuationCount === 0 && remainingWords.length > 0) {
          // Keep the first continuation word intact even in an exceptionally
          // narrow card; it must never be reduced to a fragment.
          continuationCount = 1;
          nextHasMore = continuationCount < remainingWords.length;
        }

        nextContinuation = remainingWords.slice(0, continuationCount).join(" ");
      }

      setLead(nextLead);
      setContinuation(nextContinuation);
      setHasMore(nextHasMore);
    };

    updateExcerpt();
    const observer = new ResizeObserver(updateExcerpt);
    observer.observe(container);
    return () => observer.disconnect();
  }, [text, continuationLines]);

  return (
    <div
      ref={containerRef}
      className="relative mt-2 [word-break:normal] [overflow-wrap:normal] [hyphens:none]"
    >
      <span
        ref={leadProbeRef}
        aria-hidden="true"
        className="text-xl font-medium leading-snug text-foreground/90"
      />
      <span
        ref={continuationProbeRef}
        aria-hidden="true"
        className="text-sm leading-5 text-muted-foreground"
      />
      <span className="block text-xl font-medium leading-snug text-foreground/90">
        {lead}
      </span>
      {continuation && (
        <span className="block overflow-hidden text-sm leading-5 text-muted-foreground" style={{ maxHeight: `${continuationLines * 20}px` }}>
          {continuation}{hasMore ? "…" : ""}
        </span>
      )}
    </div>
  );
}

export function FeaturedPortfolioCard({
  items,
  journalItems,
  archiveItems,
}: {
  items: PortfolioItem[];
  journalItems: JournalItem[];
  archiveItems: ArchiveItem[];
}) {
  const [selected, setSelected] = useState<Selection>(() => ({
    portfolio: items[0] ?? null,
    journal: journalItems[0] ?? null,
    archive: archiveItems[0] ?? null,
  }));

  useEffect(() => {
    setSelected({
      portfolio: pickRandom(items),
      journal: pickRandom(journalItems),
      archive: pickRandom(archiveItems),
    });
  }, [items, journalItems, archiveItems]);

  const cards = [
    selected.portfolio && {
      key: selected.portfolio.id,
      href: sitePath(`/portfolio/${selected.portfolio.id}`),
      label: "PORTFOLIO",
      title: selected.portfolio.data.title,
      description: selected.portfolio.data.description,
      image: selected.portfolio.heroImage,
      tags: selected.portfolio.data.tags,
    },
    selected.journal && {
      key: selected.journal.id,
      href: sitePath(`/blog/${selected.journal.id}`),
      label: "JOURNAL",
      title: selected.journal.data.title,
      description: selected.journal.data.description,
      image: sitePath(selected.journal.previewImage),
      tags: selected.journal.data.facets,
    },
    selected.archive && {
      key: selected.archive.id,
      href: sitePath(`/archive/${selected.archive.id}`),
      label: "ARCHIVE",
      title: selected.archive.data.title,
      description: selected.archive.body,
      image: sitePath(selected.archive.data.image),
      tags: selected.archive.data.hashtags,
    },
  ].filter((card): card is NonNullable<typeof card> => Boolean(card));

  return (
    <div className="grid grid-cols-1 md:grid-cols-3 gap-4 select-none">
      {cards.map((item) => (
        <a
          key={item.key}
          href={item.href}
          className="group block bg-muted border border-border overflow-hidden hover:border-secondary-foreground/30 relative hover:bg-background active:scale-100 hover:scale-102 animation"
        >
          <div className="aspect-4/3 overflow-hidden">
            <img
              loading="lazy"
              width={1200}
              src={item.image}
              alt={item.title}
              className="w-full h-full object-cover grayscale-100 group-hover:grayscale-0 animation"
            />
          </div>

          <div className="p-4 bg-muted group-hover:bg-card animation z-10">
            <span className="text-xs uppercase tracking-wider text-muted-foreground">{item.label}</span>
            {item.label === "PORTFOLIO" ? (
              <>
                <span className="mt-2 text-xl font-medium leading-snug text-foreground/90 group-hover:text-foreground/90 animation line-clamp-1">{item.title}</span>
                <WordSafeExcerpt text={item.description} />
              </>
            ) : item.label === "ARCHIVE" ? (
              <LeadLineExcerpt text={item.description} continuationLines={2} />
            ) : (
              <LeadLineExcerpt text={item.description} continuationLines={2} />
            )}

            {item.tags && item.tags.length > 0 && (
              <div className="flex flex-wrap gap-1.5 mt-3">
                {item.tags.slice(0, 3).map((keyword) => (
                  <span key={keyword} className="text-xs px-2 py-0.5 bg-background group-hover:bg-muted text-muted-foreground/80 rounded-sm border border-border animation">
                    {keyword}
                  </span>
                ))}
              </div>
            )}
          </div>
        </a>
      ))}
    </div>
  );
}
