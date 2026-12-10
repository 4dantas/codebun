import { Alert } from "@heroui/react";

export function Problem({ text }: { text: string }) {
  if (!text) return null;
  return (
    <Alert status="danger" role="alert">
      <Alert.Indicator />
      <Alert.Content>
        <Alert.Description>{text}</Alert.Description>
      </Alert.Content>
    </Alert>
  );
}
