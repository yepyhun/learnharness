"use client";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { LhViewMessage, LhViewPart } from "@/src/core";
import { ArrowDownIcon, DownloadIcon } from "lucide-react";
import type { ComponentProps } from "react";
import { useCallback, useEffect } from "react";
import { StickToBottom, useStickToBottomContext } from "use-stick-to-bottom";

/** True iff an ancestor between `target` and `boundary` is a real vertical
 *  scroll container that still has room to scroll upward (`scrollTop > 0`). */
export function canDescendantScrollUp(
  target: EventTarget | null,
  boundary: HTMLElement
): boolean {
  let node: Node | null = target instanceof Node ? target : null;
  while (node && node !== boundary) {
    if (node instanceof HTMLElement) {
      const { overflowY } = getComputedStyle(node);
      if (
        (overflowY === "auto" || overflowY === "scroll") &&
        node.scrollHeight - node.clientHeight >= 2 &&
        node.scrollTop > 0
      ) {
        return true;
      }
    }
    node = node.parentNode;
  }
  return false;
}

/** Capture-phase upward-scroll escape + negative-resize re-lock guard for
 *  `use-stick-to-bottom`:
 *  1. `use-stick-to-bottom`'s bubble `wheel` handler stops at any descendant
 *     whose computed `overflow` is `auto`/`scroll` (even horizontal-only boxes
 *     or inner containers already at `scrollTop === 0`).
 *  2. Its `ResizeObserver` re-locks `isAtBottom = true` whenever content
 *     shrinks (`difference < 0`) within 70px of the bottom (e.g. from
 *     `content-visibility: auto` rows laying out as you scroll up), and then
 *     yanks the viewport back down on the next positive resize. */
function useConversationScrollEscape() {
  const { scrollRef, contentRef, stopScroll, state } =
    useStickToBottomContext();

  useEffect(() => {
    const scrollEl = scrollRef.current;
    if (!scrollEl) return;

    let userEscapedUp = false;
    let lastScrollTop = scrollEl.scrollTop;

    const escapeNow = () => {
      userEscapedUp = true;
      stopScroll();
      if (state) {
        state.animation = undefined;
        state.velocity = 0;
        state.accumulated = 0;
      }
    };

    const onWheelCapture = (event: WheelEvent) => {
      if (event.deltaY === 0) return;
      if (event.deltaY > 0) {
        userEscapedUp = false;
        return;
      }
      if (state?.animation?.ignoreEscapes) return;
      if (scrollEl.scrollHeight <= scrollEl.clientHeight) return;
      if (canDescendantScrollUp(event.target, scrollEl)) return;
      escapeNow();
    };

    const onScroll = () => {
      const currentScrollTop = scrollEl.scrollTop;
      const prevScrollTop = lastScrollTop;
      lastScrollTop = currentScrollTop;

      if (state?.resizeDifference) return;
      if (currentScrollTop < prevScrollTop) {
        // Ignore use-stick-to-bottom's own 1px clamp from scrollHeight-clientHeight
        // to targetScrollTop (= scrollHeight - 1 - clientHeight) when not escaped.
        const target = state?.targetScrollTop ?? 0;
        if (currentScrollTop >= target && !state?.escapedFromLock) return;
        if (!state?.animation?.ignoreEscapes) {
          escapeNow();
        }
      } else if (currentScrollTop > prevScrollTop) {
        userEscapedUp = false;
      }
    };

    scrollEl.addEventListener("wheel", onWheelCapture, {
      capture: true,
      passive: true,
    });
    scrollEl.addEventListener("scroll", onScroll, { passive: true });

    let ro: ResizeObserver | undefined;
    const contentEl = contentRef.current;
    if (contentEl && typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => {
        if (
          userEscapedUp &&
          state &&
          state.resizeDifference < 0 &&
          state.isAtBottom &&
          !state.animation
        ) {
          stopScroll();
        }
      });
      ro.observe(contentEl);
    }

    return () => {
      scrollEl.removeEventListener("wheel", onWheelCapture, { capture: true });
      scrollEl.removeEventListener("scroll", onScroll);
      ro?.disconnect();
    };
  }, [scrollRef, contentRef, stopScroll, state]);
}

export type ConversationProps = ComponentProps<typeof StickToBottom>;

export const Conversation = ({ className, ...props }: ConversationProps) => (
  <StickToBottom
    className={cn("relative flex-1 overflow-y-hidden", className)}
    initial="smooth"
    resize="smooth"
    role="log"
    {...props}
  />
);

export type ConversationContentProps = ComponentProps<
  typeof StickToBottom.Content
>;

export const ConversationContent = ({
  className,
  ...props
}: ConversationContentProps) => {
  useConversationScrollEscape();
  return (
    <StickToBottom.Content
      className={cn("flex flex-col gap-8 p-4", className)}
      {...props}
    />
  );
};

export type ConversationEmptyStateProps = ComponentProps<"div"> & {
  title?: string;
  description?: string;
  icon?: React.ReactNode;
};

export const ConversationEmptyState = ({
  className,
  title = "No messages yet",
  description = "Start a conversation to see messages here",
  icon,
  children,
  ...props
}: ConversationEmptyStateProps) => (
  <div
    className={cn(
      "flex size-full flex-col items-center justify-center gap-3 p-8 text-center",
      className
    )}
    {...props}
  >
    {children ?? (
      <>
        {icon && <div className="text-muted-foreground">{icon}</div>}
        <div className="space-y-1">
          <h3 className="font-medium text-sm">{title}</h3>
          {description && (
            <p className="text-muted-foreground text-sm">{description}</p>
          )}
        </div>
      </>
    )}
  </div>
);

export type ConversationScrollButtonProps = ComponentProps<typeof Button>;

export const ConversationScrollButton = ({
  className,
  ...props
}: ConversationScrollButtonProps) => {
  const { isAtBottom, scrollToBottom } = useStickToBottomContext();

  const handleScrollToBottom = useCallback(() => {
    scrollToBottom();
  }, [scrollToBottom]);

  return (
    !isAtBottom && (
      <Button
        className={cn(
          "absolute bottom-4 left-[50%] translate-x-[-50%] rounded-full dark:bg-background dark:hover:bg-muted",
          className
        )}
        onClick={handleScrollToBottom}
        size="icon"
        type="button"
        variant="outline"
        aria-label="Scroll to bottom"
        {...props}
      >
        <ArrowDownIcon className="size-4" />
      </Button>
    )
  );
};

const getMessageText = (message: LhViewMessage): string =>
  message.parts
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("");

export type ConversationDownloadProps = Omit<
  ComponentProps<typeof Button>,
  "onClick"
> & {
  messages: LhViewMessage[];
  filename?: string;
  formatMessage?: (message: LhViewMessage, index: number) => string;
};

const defaultFormatMessage = (message: LhViewMessage): string => {
  const roleLabel =
    message.role.charAt(0).toUpperCase() + message.role.slice(1);
  return `**${roleLabel}:** ${getMessageText(message)}`;
};

export const messagesToMarkdown = (
  messages: LhViewMessage[],
  formatMessage: (
    message: LhViewMessage,
    index: number
  ) => string = defaultFormatMessage
): string => messages.map((msg, i) => formatMessage(msg, i)).join("\n\n");

export const ConversationDownload = ({
  messages,
  filename = "conversation.md",
  formatMessage = defaultFormatMessage,
  className,
  children,
  ...props
}: ConversationDownloadProps) => {
  const handleDownload = useCallback(() => {
    const markdown = messagesToMarkdown(messages, formatMessage);
    const blob = new Blob([markdown], { type: "text/markdown" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.append(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }, [messages, filename, formatMessage]);

  return (
    <Button
      className={cn(
        "absolute top-4 right-4 rounded-full dark:bg-background dark:hover:bg-muted",
        className
      )}
      onClick={handleDownload}
      size="icon"
      type="button"
      variant="outline"
      {...props}
    >
      {children ?? <DownloadIcon className="size-4" />}
    </Button>
  );
};
