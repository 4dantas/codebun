import { fill, type Locale, type Vars } from "../../../src/i18n";

export const pt = {
  "documents.history.title": "Histórico local",
  "documents.diagnostics.title": "Problemas",
  "documents.diagnostics.invalid": "Sintaxe inválida",
  "documents.diagnostics.incomplete": "Sintaxe incompleta",
  "documents.diagnostics.empty": "Nenhum problema encontrado",
  "documents.code": "Código",
  "documents.preview": "Prévia",
  "documents.table.title": "Tabela",
  "documents.table.expand": "Ampliar tabela",
  "documents.table.filter": "Filtrar linhas",
  "documents.table.empty": "Nenhuma linha encontrada",
  "documents.table.size": "Linhas: {rows} · Colunas: {columns}",
  "documents.split": "Dividir",
  "documents.diagram.title": "Diagrama Mermaid",
  "documents.diagram.source": "Código do diagrama",
  "documents.diagram.error": "Confira a sintaxe do diagrama Mermaid.",
  "documents.diagram.expand": "Ampliar diagrama",
  "documents.diagram.fit": "Ajustar à tela",
  "documents.diagram.fitWidth": "Ajustar à largura",
  "documents.diagram.reset": "Redefinir zoom",
  "documents.diagram.zoomIn": "Aumentar zoom",
  "documents.diagram.zoomOut": "Diminuir zoom",
  "documents.diagram.zoomPreset": "Selecionar zoom",
  "documents.diagram.visual": "Ver diagrama",
  "documents.diagram.code": "Ver código",
  "documents.diagram.copy": "Copiar código",
  "documents.diagram.copied": "Copiado",
  "documents.diagram.export": "Exportar diagrama",
  "documents.diagram.downloadSvg": "Baixar SVG",
  "documents.diagram.downloadPng": "Baixar PNG (alta resolução)",
  "documents.diagram.copySvg": "Copiar SVG",
  "documents.diagram.hintInline":
    "Ctrl+Scroll zoom · Arraste para mover · Duplo clique aproxima",
  "documents.diagram.hintInteractive":
    "Scroll zoom · Arraste para mover · F ajustar · W largura · 0 100% · Esc fecha",
  "documents.diagram.hintStandalone":
    "Scroll zoom · Arraste para mover · F ajustar · W largura · 0 100%",
  "documents.diagram.light": "Fundo claro",
  "documents.diagram.dark": "Fundo escuro",
  "documents.image.expand": "Ampliar imagem",
  "documents.image.title": "Imagem",
  "documents.image.hintInline":
    "Ctrl+Scroll zoom · Arraste para mover · Duplo clique aproxima",
  "documents.image.hintInteractive":
    "Scroll zoom · Arraste para mover · F ajustar · W largura · 0 100%",
  "documents.pdf.fitPage": "Ajustar à página",
  "documents.breadcrumbs": "Caminho do arquivo",
  "documents.reveal": "Mostrar {name} na árvore",
  "documents.loading": "Carregando documento…",
  "documents.retry": "Tentar novamente",
  "documents.pdf.title": "Documento PDF",
  "documents.pdf.previous": "Página anterior",
  "documents.pdf.next": "Próxima página",
  "documents.pdf.page": "Página",
  "documents.pdf.count": "de {count}",
  "documents.pdf.zoom": "Zoom",
  "documents.pdf.out": "Diminuir zoom",
  "documents.pdf.in": "Aumentar zoom",
  "documents.pdf.fit": "Ajustar à largura",
  "documents.pdf.copy": "Copiar texto do documento",
  "documents.pdf.copied": "Texto copiado",
  "documents.pdf.copyError":
    "Não foi possível copiar o texto. Selecione um trecho na página e use o comando Copiar.",
  "documents.pdf.extracting": "Extraindo texto…",
  "documents.pdf.empty":
    "Este PDF não contém texto selecionável. Pode ser uma digitalização; OCR não está disponível.",
  "documents.pdf.error":
    "Não foi possível abrir este PDF. Tente novamente ou escolha outro arquivo.",
  "documents.pdf.invalid":
    "PDF inválido ou incompleto. Verifique o arquivo ou escolha outro PDF.",
  "documents.pdf.password":
    "Este PDF exige uma senha. Abra uma cópia sem proteção para visualizá-lo aqui.",
  "documents.pdf.large": "Este PDF excede o limite de 20 MB para visualização.",
  "documents.pdf.textLimit":
    "O texto do documento excede o limite de extração. Copie uma seleção ou use um documento menor.",
  "documents.open": "Abrir outro arquivo…",
  "documents.read.changed":
    "O documento mudou durante a leitura. Tente novamente.",
  "documents.read.invalid":
    "Não foi possível ler o texto deste documento. Verifique o arquivo e seu formato.",
  "documents.read.large": "O documento excede o limite de leitura de 20 MB.",
  "documents.read.header": "Documento {name}\nCaminho: {path}\n\n{text}",
  "documents.read.fallback":
    "{name} foi anexado como arquivo, sem extração de texto. {reason}",
  "documents.html.title": "Prévia HTML isolada",
  "documents.html.notice":
    "Prévia estática: scripts, links, rede e assets locais estão bloqueados. Estilos embutidos e imagens data: são exibidos.",
  "documents.html.error":
    "Não foi possível montar a prévia. Volte ao código para revisar o HTML.",
  "documents.draft.found":
    "Há um rascunho local de {date}. Recupere-o ou descarte-o para continuar.",
  "documents.draft.changed":
    "O arquivo no disco mudou desde o rascunho. A recuperação preserva as duas versões; salvar exigirá resolver o conflito.",
  "documents.draft.restore": "Recuperar rascunho",
  "documents.draft.discard": "Descartar rascunho",
  "documents.draft.storage":
    "Não foi possível guardar o rascunho local. Mantenha esta aba aberta e salve o arquivo para preservar as alterações.",
  "documents.draft.missing":
    "O arquivo original não está disponível. Seu texto está preservado; salve uma cópia em outro caminho.",
  "documents.draft.saveAs": "Salvar como…",
  "documents.draft.savedAs": "Cópia salva em {path}.",
  "documents.draft.pending": "Recupere ou descarte o rascunho antes de salvar.",
  "documents.saveAs.title": "Salvar uma cópia",
  "documents.saveAs.name": "Nome do arquivo",
  "documents.saveAs.help":
    "Escolha o nome do arquivo. Na próxima etapa, selecione a pasta no diálogo do sistema. Arquivos existentes não serão substituídos.",
  "documents.saveAs.folder": "Escolher pasta…",
  "documents.saveAs.cancel": "Cancelar",
  "documents.saveAs.invalid":
    "Digite um nome de até 255 bytes, sem barras ou caracteres de controle. O nome não pode ser . ou ..",
};
export const en: Record<keyof typeof pt, string> = {
  "documents.history.title": "Local history",
  "documents.diagnostics.title": "Diagnostics",
  "documents.diagnostics.invalid": "Invalid syntax",
  "documents.diagnostics.incomplete": "Incomplete syntax",
  "documents.diagnostics.empty": "No diagnostics",
  "documents.code": "Code",
  "documents.preview": "Preview",
  "documents.table.title": "Table",
  "documents.table.expand": "Expand table",
  "documents.table.filter": "Filter rows",
  "documents.table.empty": "No matching rows",
  "documents.table.size": "Rows: {rows} · Columns: {columns}",
  "documents.split": "Split",
  "documents.diagram.title": "Mermaid diagram",
  "documents.diagram.source": "Diagram source",
  "documents.diagram.error": "Check the Mermaid diagram syntax.",
  "documents.diagram.expand": "Expand diagram",
  "documents.diagram.fit": "Fit to view",
  "documents.diagram.fitWidth": "Fit to width",
  "documents.diagram.reset": "Reset zoom",
  "documents.diagram.zoomIn": "Zoom in",
  "documents.diagram.zoomOut": "Zoom out",
  "documents.diagram.zoomPreset": "Choose zoom level",
  "documents.diagram.visual": "Show diagram",
  "documents.diagram.code": "Show source",
  "documents.diagram.copy": "Copy source",
  "documents.diagram.copied": "Copied",
  "documents.diagram.export": "Export diagram",
  "documents.diagram.downloadSvg": "Download SVG",
  "documents.diagram.downloadPng": "Download PNG (high-res)",
  "documents.diagram.copySvg": "Copy SVG",
  "documents.diagram.hintInline":
    "Ctrl+Scroll zoom · Drag to pan · Double-click zooms",
  "documents.diagram.hintInteractive":
    "Scroll zoom · Drag to pan · F fit · W width · 0 100% · Esc close",
  "documents.diagram.hintStandalone":
    "Scroll zoom · Drag to pan · F fit · W width · 0 100%",
  "documents.diagram.light": "Light background",
  "documents.diagram.dark": "Dark background",
  "documents.image.expand": "Expand image",
  "documents.image.title": "Image",
  "documents.image.hintInline":
    "Ctrl+Scroll zoom · Drag to pan · Double-click zooms",
  "documents.image.hintInteractive":
    "Scroll zoom · Drag to pan · F fit · W width · 0 100%",
  "documents.pdf.fitPage": "Fit page",
  "documents.breadcrumbs": "File path",
  "documents.reveal": "Reveal {name} in tree",
  "documents.loading": "Loading document…",
  "documents.retry": "Try again",
  "documents.pdf.title": "PDF document",
  "documents.pdf.previous": "Previous page",
  "documents.pdf.next": "Next page",
  "documents.pdf.page": "Page",
  "documents.pdf.count": "of {count}",
  "documents.pdf.zoom": "Zoom",
  "documents.pdf.out": "Zoom out",
  "documents.pdf.in": "Zoom in",
  "documents.pdf.fit": "Fit width",
  "documents.pdf.copy": "Copy document text",
  "documents.pdf.copied": "Text copied",
  "documents.pdf.copyError":
    "Could not copy text. Select text on the page and use the Copy command.",
  "documents.pdf.extracting": "Extracting text…",
  "documents.pdf.empty":
    "This PDF contains no selectable text. It may be a scan; OCR is not available.",
  "documents.pdf.error":
    "Could not open this PDF. Try again or choose another file.",
  "documents.pdf.invalid":
    "Invalid or incomplete PDF. Check the file or choose another PDF.",
  "documents.pdf.password":
    "This PDF requires a password. Open an unprotected copy to view it here.",
  "documents.pdf.large": "This PDF exceeds the 20 MB preview limit.",
  "documents.pdf.textLimit":
    "Document text exceeds the extraction limit. Copy a selection or use a smaller document.",
  "documents.open": "Open another file…",
  "documents.read.changed": "The document changed while reading it. Try again.",
  "documents.read.invalid":
    "Could not read text from this document. Check the file and its format.",
  "documents.read.large": "The document exceeds the 20 MB reading limit.",
  "documents.read.header": "Document {name}\nPath: {path}\n\n{text}",
  "documents.read.fallback":
    "{name} was attached as a file, without text extraction. {reason}",
  "documents.html.title": "Isolated HTML preview",
  "documents.html.notice":
    "Static preview: scripts, links, network and local assets are blocked. Embedded styles and data: images are displayed.",
  "documents.html.error":
    "Could not build the preview. Return to the code to review the HTML.",
  "documents.draft.found":
    "There is a local draft from {date}. Restore or discard it to continue.",
  "documents.draft.changed":
    "The file on disk changed since this draft. Recovery preserves both versions; saving requires resolving the conflict.",
  "documents.draft.restore": "Restore draft",
  "documents.draft.discard": "Discard draft",
  "documents.draft.storage":
    "Could not store the local draft. Keep this tab open and save the file to preserve your changes.",
  "documents.draft.missing":
    "The original file is unavailable. Your text is preserved; save a copy at another path.",
  "documents.draft.saveAs": "Save as…",
  "documents.draft.savedAs": "Copy saved to {path}.",
  "documents.draft.pending": "Restore or discard the draft before saving.",
  "documents.saveAs.title": "Save a copy",
  "documents.saveAs.name": "File name",
  "documents.saveAs.help":
    "Choose the file name. Next, select a folder in the system dialog. Existing files will not be replaced.",
  "documents.saveAs.folder": "Choose folder…",
  "documents.saveAs.cancel": "Cancel",
  "documents.saveAs.invalid":
    "Enter a name of up to 255 bytes, without slashes or control characters. The name cannot be . or ..",
};
const documentMessagesByLocale = { pt, en };
export const documentT =
  (locale: Locale) => (key: keyof typeof pt, interpolations?: Vars) =>
    fill(documentMessagesByLocale[locale][key], interpolations);
