"use client";

import { useTranslations, useLocale } from "next-intl";
import Link from "next/link";
import { User, GithubLogo, DiscordLogo } from "@phosphor-icons/react";
import type { CourseCredit } from "@/lib/courses/course-credit";
import { truncateAddress } from "@/lib/utils";
import {
  profileDisplayName,
  type PublicProfile,
} from "@/lib/profiles/public-profile";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { VerifiedBadge } from "@/components/profile/verified-badge";
import { XProfileLink } from "@/components/profile/x-profile-link";

interface InstructorCardProps {
  /** The course's on-chain `Course.creator` wallet (issue #478). */
  creatorWallet: string;
  /**
   * The wallet's resolved public academy profile (B4), or `null` when there
   * isn't one (no profile yet, private, or deleted) — renders a truncated
   * wallet instead of a blank instructor section.
   */
  profile: PublicProfile | null;
  /**
   * The named author of a course published from someone else's wallet. It
   * replaces the wallet's profile entirely, and has no profile page to link.
   */
  credit?: CourseCredit | null;
}

/**
 * Course-detail instructor identity (issue #478, B4). Shows the resolved
 * academy profile — avatar, username (linked to the public profile page),
 * bio, socials — when one exists; otherwise falls back to the raw creator
 * wallet, truncated, never blank.
 */
export function InstructorCard({
  creatorWallet,
  profile: walletProfile,
  credit,
}: InstructorCardProps) {
  const profile = credit ? null : walletProfile;
  const t = useTranslations("courses");
  const locale = useLocale();
  const socials = profile?.socialLinks;
  // Editorial name when an admin has set one, generated username otherwise.
  const name = credit?.name ?? (profile ? profileDisplayName(profile) : null);
  // X is not in this row: a verified author's X sits next to the badge.
  const hasSocials = Boolean(socials && (socials.github || socials.discord));

  return (
    <div className="flex items-start gap-3">
      <Avatar className="h-9 w-9 shrink-0 border border-border">
        {profile?.avatarUrl && name && (
          <AvatarImage src={profile.avatarUrl} alt={name} />
        )}
        <AvatarFallback className="text-xs font-bold">
          {name ? (
            name.slice(0, 2).toUpperCase()
          ) : (
            <User
              size={18}
              weight="duotone"
              className="text-text-3"
              aria-hidden="true"
            />
          )}
        </AvatarFallback>
      </Avatar>
      <div className="min-w-0">
        <p className="font-display text-[13px] font-bold">
          {t("courseBy")}{" "}
          {credit ? (
            <>
              <span className="text-text">{credit.name}</span>
              <VerifiedBadge kind={credit.verifiedKind} className="ml-1" />
            </>
          ) : profile && name ? (
            <>
              {/* The LINK still uses `username`: it is unique and route-safe,
                  which a free-text display name is not. */}
              <Link
                href={`/${locale}/profile/${encodeURIComponent(profile.username)}`}
                className="text-text underline-offset-2 hover:underline"
              >
                {name}
              </Link>
              {profile.verified && (
                <VerifiedBadge kind={profile.verifiedKind} className="ml-1" />
              )}
              {/* Admin-set, verified authors only (chk_profiles_x_username). */}
              {profile.verified && profile.xUsername && (
                <XProfileLink username={profile.xUsername} className="ml-1" />
              )}
            </>
          ) : (
            <span className="font-mono text-text-3">
              {truncateAddress(creatorWallet)}
            </span>
          )}
        </p>

        {profile?.bio && (
          <p className="mt-0.5 line-clamp-1 max-w-md text-xs text-text-3">
            {profile.bio}
          </p>
        )}

        {hasSocials && (
          <div className="mt-1 flex items-center gap-2.5">
            {socials?.github && (
              <a
                href={`https://github.com/${socials.github}`}
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center gap-1 text-[11px] font-medium text-text-3 transition-colors hover:text-text"
              >
                <GithubLogo size={12} weight="bold" aria-hidden="true" />
                GitHub
              </a>
            )}
            {socials?.discord && (
              <span className="flex items-center gap-1 text-[11px] font-medium text-text-3">
                <DiscordLogo size={12} weight="bold" aria-hidden="true" />
                {socials.discord}
              </span>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
