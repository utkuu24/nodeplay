"use client";

import { useState } from "react";

export function Avatar({
  userId,
  name,
  tag,
  className = "",
}: {
  userId: string;
  name: string;
  tag?: string | null;
  className?: string;
}) {
  const [failedTag, setFailedTag] = useState<string | null>(null);
  return (
    <span
      className={`flex shrink-0 items-center justify-center overflow-hidden rounded-full border border-bronze/40 font-semibold text-bronze ${className}`}
    >
      {tag && tag !== failedTag ? (
        <img
          src={`/api/users/${encodeURIComponent(userId)}/avatar?v=${tag}`}
          alt=""
          className="size-full object-cover"
          onError={() => setFailedTag(tag)}
        />
      ) : (
        name.charAt(0).toLocaleUpperCase("tr")
      )}
    </span>
  );
}
