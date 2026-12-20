import { receptionPhone } from "@/lib/reception-phone"
import { ConceptTrafficTracker } from "@/components/concept-traffic-tracker"
import type { Metadata } from "next";
import AnalyticsConsent from "./AnalyticsConsent";
import "./styles.css";
import "./giftbox-detail.css";
import "./premium.css";

const siteUrl = "https://www.greenplanet.dk";
const structuredData = {
  "@context": "https://schema.org",
  "@type": "Store",
  telephone: receptionPhone.e164,
  name: "Greenplanet",
  url: siteUrl,
  image: `${siteUrl}/brand/greenplanet-logo-mint.png`,
  email: "hello@greenplanet.dk",
  address: {
    "@type": "PostalAddress",
    streetAddress: "Bøgevejen 6",
    postalCode: "2850",
    addressLocality: "Nærum",
    addressCountry: "DK"
  },
  vatID: "DK44640376",
  priceRange: "$$",
  sameAs: ["https://www.instagram.com/greenplanet.dk/"]
};

export const metadata: Metadata = {
  metadataBase: new URL(siteUrl),
  title: {
    default: "Greenplanet | Barsels- og babygaver i flotte gaveæsker",
    template: "%s | Greenplanet"
  },
  description: "Greenplanet samler barselsgaver, babygaver og gaveæsker til nybagte mødre med personlig hilsen, gavekasse og direkte levering.",
  keywords: [
    "barselsgave",
    "babygave",
    "gaveæske",
    "gaveæske til nybagt mor",
    "barselsgave til mor",
    "babyshower gave",
    "activewear",
    "leggings",
    "sports-bh",
    "Greenplanet"
  ],
  applicationName: "Greenplanet",
  authors: [{ name: "Greenplanet" }],
  creator: "Greenplanet",
  publisher: "Greenplanet",
  alternates: {
    canonical: "/"
  },
  openGraph: {
    type: "website",
    locale: "da_DK",
    url: siteUrl,
    siteName: "Greenplanet",
    title: "Greenplanet | Barsels- og babygaver i flotte gaveæsker",
    description: "Barselsgaver, babygaver og gaveæsker til nybagte mødre med personlig hilsen og direkte levering.",
    images: [
      {
        url: "/greenplanet-premium-hero.png",
        width: 1536,
        height: 1024,
        alt: "Greenplanet gaveæske med udvalgte produkter og personlig hilsen"
      }
    ]
  },
  twitter: {
    card: "summary_large_image",
    title: "Greenplanet | Barsels- og babygaver i flotte gaveæsker",
    description: "Barselsgaver, babygaver og gaveæsker til nybagte mødre med personlig hilsen og direkte levering.",
    images: ["/greenplanet-premium-hero.png"]
  },
  robots: {
    index: true,
    follow: true,
    googleBot: {
      index: true,
      follow: true,
      "max-image-preview": "large",
      "max-snippet": -1
    }
  },
  category: "webshop"
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="da">
      <body>
        <script
          type="application/ld+json"
          suppressHydrationWarning
          dangerouslySetInnerHTML={{ __html: JSON.stringify(structuredData) }}
        />
        {children}
        <AnalyticsConsent />
        <ConceptTrafficTracker />
      </body>
    </html>
  );
}
