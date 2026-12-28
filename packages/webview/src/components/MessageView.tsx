import { Fragment, useContext } from "react";
import { contextKey, splitContentWithContexts } from "@runfold/agent-core";
import { FileRefChip } from "../FileRefChip";
import { formatTimestamp, imageMetaTitle } from "../format";
import type { UiMessage } from "../state";
import { AssistantMessageView } from "./AssistantMessageView";
import { ImageHoverHint, ImagePreviewContext } from "./ImageLightbox";

export function MessageView({ message }: { message: UiMessage }) {
  const imagePreview = useContext(ImagePreviewContext);
  if (message.role === "user") {
    const contentParts = splitContentWithContexts(message.content, message.contexts);
    const hasText = contentParts.some(
      (part) => part.type === "context" || part.text.trim().length > 0,
    );
    return (
      <div className="message user-message" data-turn-id={message.id}>
        {message.images && message.images.length > 0 && (
          <div className="message-images">
            {message.images.map((image, index) => (
              <button
                type="button"
                key={`${image.name ?? "image"}-${index}`}
                className="message-image-item"
                title={`查看大图 · ${imageMetaTitle(image, index)}`}
                aria-label={`查看大图：${image.name ?? `图片 ${index + 1}`}`}
                onClick={() =>
                  imagePreview.open({
                    dataUrl: image.dataUrl,
                    title: imageMetaTitle(image, index),
                  })
                }
              >
                <img
                  src={image.dataUrl}
                  alt={image.name ?? `图片 ${index + 1}`}
                  title={imageMetaTitle(image, index)}
                />
                <span className="message-image-index" aria-hidden="true">
                  {index + 1}
                </span>
                <ImageHoverHint />
              </button>
            ))}
          </div>
        )}
        {hasText && (
          <div className="bubble">
            {contentParts.map((part, index) =>
              part.type === "context" ? (
                <FileRefChip key={`ctx-${index}-${contextKey(part.item)}`} item={part.item} />
              ) : (
                <Fragment key={`text-${index}`}>{part.text}</Fragment>
              ),
            )}
          </div>
        )}
        {message.timestamp !== undefined && (
          <div className="user-message-time">{formatTimestamp(message.timestamp)}</div>
        )}
      </div>
    );
  }

  return <AssistantMessageView message={message} />;
}
