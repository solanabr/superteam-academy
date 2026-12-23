"use client";

import Image from "next/image";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { ArrowRight } from "@phosphor-icons/react";
import type { Course } from "@superteam-lms/types";
import {
  catalogHref,
  COLLECTION_COVERS,
  type CollectionId,
} from "@/lib/courses/collections";
import { cn } from "@/lib/utils";
import { buttonVariants } from "@/components/ui/button";

const MAX_COVERS = 3;

interface CollectionCardProps {
  id: CollectionId;
  courses: Course[];
  style?: React.CSSProperties;
}

/** One course collection on the catalog's front page. The whole card is the link. */
export function CollectionCard({ id, courses, style }: CollectionCardProps) {
  const t = useTranslations("courses");
  const locale = useLocale();

  const covers =
    COLLECTION_COVERS[id] ??
    courses.slice(0, MAX_COVERS).map((c) => c.thumbnail || "/cover.png");
  const lessons = courses.reduce(
    (sum, c) =>
      sum + (c.modules ?? []).reduce((n, m) => n + (m.lessons?.length ?? 0), 0),
    0
  );
  const hours = Math.round(courses.reduce((sum, c) => sum + c.duration, 0));

  return (
    <Link
      href={catalogHref(locale, id)}
      className="collection-card"
      data-collection={id}
      aria-labelledby={`collection-${id}-name`}
      aria-describedby={`collection-${id}-desc`}
      style={style}
    >
      <div className="collection-stage" aria-hidden="true">
        <div className="collection-fan" data-count={covers.length}>
          {covers.map((src, i) => (
            <div key={i} className="collection-cover">
              <Image src={src} alt="" width={400} height={225} sizes="260px" />
            </div>
          ))}
        </div>
      </div>

      <div className="collection-body">
        <h2 id={`collection-${id}-name`} className="collection-name">
          {t(`collection.${id}.name`)}
        </h2>
        <p id={`collection-${id}-desc`} className="collection-desc">
          {t(`collection.${id}.description`)}
        </p>
        <div className="collection-foot">
          <div className="collection-stats">
            <strong className="collection-count">
              {t("collection.courseCount", { count: courses.length })}
            </strong>
            <span>
              {lessons} {t("lessons")} · {hours} {t("hours")}
            </span>
          </div>
          {/* A span wearing the Button's classes: the card is already the link. */}
          <span
            className={cn(
              buttonVariants({ variant: "primary", size: "sm" }),
              "collection-cta"
            )}
            aria-hidden="true"
          >
            {t("collection.explore")}
            <ArrowRight size={14} weight="bold" />
          </span>
        </div>
      </div>
    </Link>
  );
}
