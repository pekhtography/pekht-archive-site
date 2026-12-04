export interface siteConfig {
  github: { owner: string; repo: string };
  domain: string;
  bNavigation: boolean;
  homeLabel: string;
  navigationItems: navigationType[];
  bPageFind: boolean;
  bThemeToggle: boolean;
  bRssFeed: boolean;
  introduction: {
    badges: string[];
    heading: string;
    subHeadingItems: {
      type: subHeadingIconType;
      label: string;
      url: string;
    }[];
    socialItems: { type: socialIconType; url: string }[];
    description: string;
    ctaItems: { label: string; url: string; variant: variantType }[];
    support?: { label: string; url: string; variant: variantType };
  };
  featured: {
    portfolio: { visible: boolean };
    blog: { visible: boolean };
    important: "portfolio" | "blog";
  };
}

export interface portfolioConfig {
  id: string;
  source_ids: string[];
  curation?: {
    roles: { source_id: string; role: string; operation: string; evidence: { quote: string; interpretation: string }[]; necessity: string }[];
    composition_rationale: string;
    alternatives_considered: string[];
    doubts: string[];
  };
  data: {
    date: string;
    category: portfolioCategoryType;
    title: string;
    description: string;
    tags: string[];
    facets: string[];
  };
  introduction: string;
  links: { label: string; url: string }[];
  video: string | null;
  brief: { capabilities: string[]; architecture: string[] };
}

export interface blogConfig {
  id: string;
  previewImage?: string;
  data: {
    date: string;
    category: blogCategoryType;
    title: string;
    description: string;
    tags: string[];
    draft?: boolean;
    author?: string;
    facets?: string[];
  };
}

export type navigationType = "portfolio" | "journal" | "archive";

export type subHeadingIconType = "mail" | "address" | "phone" | "web";
export type socialIconType = "linkedin" | "instagram" | "youtube" | "facebook" | "bluesky" | "reddit" | "threads" | "mastodon" | "tumblr" | "twitter" | "x" | "discord" | "steam" | "twitch" | "medium" | "github" | "gitlab";

type variantType = "default" | "secondary" | "outline" | "ghost" | "destructive" | "link" | null | undefined;

export type portfolioCategoryType = string;
export type blogCategoryType = "engineering" | "workflow" | "strategy" | "devlog" | "journal";
export interface archiveConfig {
  id: string;
  data: {
    title: string;
    image: string;
    hashtags: string[];
  };
  body: string;
}