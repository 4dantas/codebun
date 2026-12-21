import { useState } from "react";
import {
  Card,
  Checkbox,
  CheckboxGroup,
  Description,
  Label,
  Radio,
  RadioGroup,
  TextArea,
} from "@heroui/react";
import type { Permission } from "../../contracts/protocol";
import { call } from "../host/store";
import { useT } from "../i18n";
import { Badge, Button, Problem } from "../design";
import { useExclusiveAction } from "../host/exclusive-action";

type Question = NonNullable<Permission["questions"]>[number];
type Answer = { picks: string[]; text: string };

function QuestionOptions({
  question,
  picks,
  disabled,
  onPick,
}: {
  question: Question;
  picks: string[];
  disabled: boolean;
  onPick: (picks: string[]) => void;
}) {
  const options = question.options ?? [];
  const description = (at: number) =>
    question.descriptions?.[at] && (
      <Description>{question.descriptions[at]}</Description>
    );
  if (!options.length)
    return <p className="font-medium">{question.question}</p>;
  if (question.multiple)
    return (
      <CheckboxGroup
        value={picks}
        isDisabled={disabled}
        onChange={(next) =>
          onPick(options.filter((option) => next.includes(option)))
        }
      >
        <Label>{question.question}</Label>
        {options.map((option, at) => (
          <Checkbox key={option} value={option}>
            <Checkbox.Content>
              <Checkbox.Control>
                <Checkbox.Indicator />
              </Checkbox.Control>
              <Label>{option}</Label>
            </Checkbox.Content>
            {description(at)}
          </Checkbox>
        ))}
      </CheckboxGroup>
    );
  return (
    <RadioGroup
      value={picks[0] ?? null}
      onChange={(next) => onPick([next])}
      isDisabled={disabled}
    >
      <Label>{question.question}</Label>
      {options.map((option, at) => (
        <Radio key={option} value={option}>
          <Radio.Content>
            <Radio.Control>
              <Radio.Indicator />
            </Radio.Control>
            <Label>{option}</Label>
          </Radio.Content>
          {description(at)}
        </Radio>
      ))}
    </RadioGroup>
  );
}

function QuestionField({
  question,
  answer,
  disabled,
  onAnswer,
}: {
  question: Question;
  answer?: Answer;
  disabled: boolean;
  onAnswer: (answer: Answer) => void;
}) {
  const t = useT();
  const hasOptions = !!question.options?.length;
  return (
    <div className="flex flex-col gap-2">
      <QuestionOptions
        question={question}
        picks={answer?.picks ?? []}
        disabled={disabled}
        onPick={(picks) => onAnswer({ picks, text: "" })}
      />
      {(!hasOptions || question.allowsOtherAnswer !== false) && (
        <TextArea
          aria-label={hasOptions ? t("remote.response") : question.question}
          placeholder={t("remote.response")}
          rows={2}
          fullWidth
          disabled={disabled}
          value={answer?.text ?? ""}
          onChange={(event) =>
            onAnswer({ picks: [], text: event.target.value })
          }
        />
      )}
    </div>
  );
}

export function PermissionDetails({ operation }: Pick<Permission, "operation">) {
  const t = useT();
  if (!operation) return null;
  const labels = {
    command: t("remote.work.command"),
    file: t("remote.work.file"),
    directory: t("remote.work.directory"),
    scope: t("remote.work.scope"),
  };
  const fields = (Object.keys(labels) as Array<keyof typeof labels>).filter((field) => operation[field]);
  if (!fields.length) return null;
  return (
    <details className="remote-operation" open>
      <summary>
        <span className="when-open">{t("remote.activity.detailHide")}</span>
        <span className="when-closed">{t("remote.activity.detailShow")}</span>
      </summary>
      <dl className="remote-reveal">
        {fields.map((field) => (
          <div key={field}>
            <dt className="text-sm text-muted">{labels[field]}</dt>
            <dd className="remote-pre font-mono">{operation[field]}</dd>
          </div>
        ))}
      </dl>
    </details>
  );
}

export function PendingQuestion({
  permission,
  disabled,
}: {
  permission: Permission;
  disabled: boolean;
}) {
  const t = useT();
  const { busy, error, run } = useExclusiveAction();
  const [answers, setAnswers] = useState<Record<number, Answer>>({});
  const questions = permission.questions ?? [];
  const answerText = (index: number) =>
    answers[index]?.text.trim() || (answers[index]?.picks.join(", ") ?? "");
  const allow = () =>
    run(() =>
      call("answerPermission", {
        id: permission.id,
        answer: {
          allow: true,
          answers: permission.questions
            ? Object.fromEntries(
                questions.map((question, index) => [
                  question.question,
                  answerText(index),
                ]),
              )
            : undefined,
          text: questions.length === 1 ? answerText(0) : undefined,
        },
      }),
    );
  const deny = () =>
    run(() => call("answerPermission", { id: permission.id, answer: { allow: false } }));
  return (
    <Card className="remote-ask" role="group" aria-label={t("remote.waiting")}>
      <Card.Header className="items-start gap-2">
        <Badge tone="warning">{t("remote.waiting")}</Badge>
        <Card.Title>{permission.title}</Card.Title>
        {permission.detail && (
          <Card.Description className="remote-pre">
            {permission.detail}
          </Card.Description>
        )}
      </Card.Header>
      <PermissionDetails operation={permission.operation} />
      {questions.length > 0 && (
        <Card.Content className="gap-4">
          {questions.map((question, index) => (
            <QuestionField
              key={index}
              question={question}
              answer={answers[index]}
              disabled={disabled}
              onAnswer={(answer) => setAnswers({ ...answers, [index]: answer })}
            />
          ))}
        </Card.Content>
      )}
      <Problem text={error} />
      <Card.Footer className="gap-2">
        <Button
          variant="primary"
          className="flex-1"
          loading={busy}
          disabled={
            disabled || questions.some((_, index) => !answerText(index))
          }
          onClick={() => void allow()}
        >
          {t(questions.length ? "remote.answer" : "remote.allow")}
        </Button>
        <Button
          className="flex-1"
          disabled={disabled || busy}
          onClick={() => void deny()}
        >
          {t("remote.deny")}
        </Button>
      </Card.Footer>
    </Card>
  );
}
