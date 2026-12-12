import { FieldError, Input, Label, Modal, TextField } from "@heroui/react";
import { useState, type FormEvent } from "react";
import { maxRemoteSessionTitleLength } from "../../../contracts/remote";
import { useT } from "../../i18n";
import { Button, Problem } from "../../design";

export interface RenameRequest {
  id: string;
  title: string;
  isOpen: boolean;
  wasSubmitted?: boolean;
}

export function validSessionTitle(title: string) {
  const trimmed = title.trim();
  return trimmed && trimmed.length <= maxRemoteSessionTitleLength
    ? trimmed
    : undefined;
}

function RenameForm({
  request,
  busy,
  error,
  onRename,
  onClose,
}: {
  request: RenameRequest;
  busy: boolean;
  error: string;
  onRename: (title: string) => void;
  onClose: () => void;
}) {
  const t = useT();
  const [title, setTitle] = useState(request.title);
  const validTitle = validSessionTitle(title);
  const isTooLong = title.trim().length > maxRemoteSessionTitleLength;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (validTitle) onRename(validTitle);
  };
  return (
    <form onSubmit={submit} className="contents">
      <Modal.Header>
        <Modal.Heading className="text-lg font-medium">
          {t("remote.renameTitle")}
        </Modal.Heading>
      </Modal.Header>
      <Modal.Body className="flex flex-col gap-3">
        <TextField
          value={title}
          onChange={setTitle}
          isInvalid={isTooLong}
          autoFocus
          fullWidth
        >
          <Label>{t("remote.sessionName")}</Label>
          <Input />
          <FieldError>
            {t("remote.nameTooLong", { count: maxRemoteSessionTitleLength })}
          </FieldError>
        </TextField>
        <Problem text={error} />
      </Modal.Body>
      <Modal.Footer>
        <Button type="button" variant="ghost" onClick={onClose}>
          {t("remote.cancel")}
        </Button>
        <Button
          type="submit"
          variant="primary"
          loading={busy}
          disabled={!validTitle}
        >
          {t("remote.save")}
        </Button>
      </Modal.Footer>
    </form>
  );
}

export function RenameSessionModal({
  request,
  busy,
  error,
  onRename,
  onClose,
}: {
  request: RenameRequest | undefined;
  busy: boolean;
  error: string;
  onRename: (title: string) => void;
  onClose: () => void;
}) {
  return (
    <Modal.Backdrop
      isOpen={!!request?.isOpen}
      onOpenChange={(isOpen) => {
        if (!isOpen) onClose();
      }}
    >
      <Modal.Container placement="center">
        <Modal.Dialog className="remote-dialog">
          {request && (
            <RenameForm
              key={`${request.id}:${request.isOpen}`}
              request={request}
              busy={busy}
              error={error}
              onRename={onRename}
              onClose={onClose}
            />
          )}
        </Modal.Dialog>
      </Modal.Container>
    </Modal.Backdrop>
  );
}
