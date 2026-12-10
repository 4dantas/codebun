export const validDocumentName = (proposedName: string) => {
  const name = proposedName.trim();
  return (
    !!name &&
    name !== "." &&
    name !== ".." &&
    !/[\\/\u0000-\u001f\u007f]/.test(name) &&
    new TextEncoder().encode(name).length <= 255
  );
};
