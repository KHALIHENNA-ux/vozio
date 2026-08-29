import type { Metadata } from "next";
import { DM_Sans, IBM_Plex_Mono, IBM_Plex_Sans_Arabic, Space_Grotesk } from "next/font/google";
import "./globals.css";

/**
 * Four faces, each with one job:
 *   Space Grotesk   headlines - a geometric grotesk with a technical edge
 *   DM Sans         running text - same lineage, quieter voice
 *   IBM Plex Mono   machine data: order refs, phone numbers, timestamps, slugs
 *   Plex Sans Arabic the Darija the agent actually speaks
 */

const spaceGrotesk = Space_Grotesk({
  variable: "--font-space-grotesk",
  subsets: ["latin"],
  weight: ["500", "700"],
  display: "swap",
});

const dmSans = DM_Sans({
  variable: "--font-dm-sans",
  subsets: ["latin"],
  display: "swap",
});

const plexMono = IBM_Plex_Mono({
  variable: "--font-plex-mono",
  subsets: ["latin"],
  weight: ["400", "500"],
  display: "swap",
});

const plexArabic = IBM_Plex_Sans_Arabic({
  variable: "--font-plex-arabic",
  subsets: ["arabic"],
  weight: ["400", "500"],
  display: "swap",
});

export const metadata: Metadata = {
  title: "Vozio - COD orders, confirmed by phone",
  description:
    "Vozio calls every cash-on-delivery customer before you ship, in Darija, French or English, and writes the outcome straight back to your orders.",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html
      lang="en"
      className={`${spaceGrotesk.variable} ${dmSans.variable} ${plexMono.variable} ${plexArabic.variable}`}
    >
      <body>{children}</body>
    </html>
  );
}
