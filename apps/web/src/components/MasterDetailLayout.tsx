import { useState, type ReactNode } from "react";
import { useIsMobile } from "../use-is-mobile.js";
import { useSwipeBack } from "../use-swipe-back.js";

export interface MasterDetailLayoutProps {
  className?: string;
  bodyClassName?: string;
  detailClassName?: string;
  detailAs?: "div" | "main";
  /** Wrap `detail` in a padded scroll region; false when the pane owns its own scroll layout. */
  detailScroll?: boolean;
  header: ReactNode;
  subHeader?: ReactNode;
  list: ReactNode;
  /** Sticky top bar shown above the detail pane on mobile while a detail is open. */
  mobileHeader?: ReactNode;
  detail: ReactNode;
  detailOpen: boolean;
  canSwipeBack: boolean;
  onBack: () => void;
}

export function MasterDetailLayout({
  className,
  bodyClassName,
  detailClassName,
  detailAs = "div",
  detailScroll = true,
  header,
  subHeader,
  list,
  mobileHeader,
  detail,
  detailOpen,
  canSwipeBack,
  onBack,
}: MasterDetailLayoutProps) {
  const isMobile = useIsMobile();
  // State rather than a ref so the gesture re-attaches whenever the detail pane remounts.
  const [detailElement, setDetailElement] = useState<HTMLElement | null>(null);
  useSwipeBack(detailElement, {
    enabled: isMobile && detailOpen && canSwipeBack,
    onBack,
  });

  const DetailTag = detailAs;
  const mobileClass = isMobile ? (detailOpen ? " mobile-detail" : " mobile-list") : "";

  return (
    <div className={`module master-detail${className ? ` ${className}` : ""}${mobileClass}`}>
      {header}
      {subHeader}
      <div className={`master-detail-body${bodyClassName ? ` ${bodyClassName}` : ""}`}>
        <div className="master-detail-list">{list}</div>
        <DetailTag
          className={`master-detail-detail${detailClassName ? ` ${detailClassName}` : ""}`}
          ref={setDetailElement}
        >
          {isMobile && detailOpen ? mobileHeader : null}
          {detailScroll ? (
            <div className="master-detail-scroll">{detail}</div>
          ) : (
            detail
          )}
        </DetailTag>
      </div>
    </div>
  );
}
