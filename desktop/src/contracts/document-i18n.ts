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
export const es: Record<keyof typeof pt, string> = {
  "documents.history.title": "Historial local",
  "documents.diagnostics.title": "Diagnósticos",
  "documents.diagnostics.invalid": "Sintaxis no válida",
  "documents.diagnostics.incomplete": "Sintaxis incompleta",
  "documents.diagnostics.empty": "Sin diagnósticos",
  "documents.code": "Código",
  "documents.preview": "Vista previa",
  "documents.table.title": "Tabla",
  "documents.table.expand": "Ampliar tabla",
  "documents.table.filter": "Filtrar filas",
  "documents.table.empty": "Sin filas coincidentes",
  "documents.table.size": "Filas: {rows} · Columnas: {columns}",
  "documents.split": "Dividir",
  "documents.diagram.title": "Diagrama de Mermaid",
  "documents.diagram.source": "Fuente del diagrama",
  "documents.diagram.error": "Compruebe la sintaxis del diagrama de Mermaid.",
  "documents.diagram.expand": "Ampliar diagrama",
  "documents.diagram.fit": "Ajustar a la vista",
  "documents.diagram.fitWidth": "Ajustar al ancho",
  "documents.diagram.reset": "Restablecer zoom",
  "documents.diagram.zoomIn": "Ampliar",
  "documents.diagram.zoomOut": "Alejar",
  "documents.diagram.zoomPreset": "Elegir el nivel de zoom",
  "documents.diagram.visual": "Mostrar diagrama",
  "documents.diagram.code": "Mostrar fuente",
  "documents.diagram.copy": "Copiar fuente",
  "documents.diagram.copied": "Copiado",
  "documents.diagram.export": "Exportar diagrama",
  "documents.diagram.downloadSvg": "Descargar SVG",
  "documents.diagram.downloadPng": "Descargar PNG (alta resolución)",
  "documents.diagram.copySvg": "Copiar SVG",
  "documents.diagram.hintInline":
    "Ctrl+Scroll zoom · Arrastrar a la bandeja · Zooms de doble clic",
  "documents.diagram.hintInteractive":
    "Desplazar el zoom · Arrastrar a la bandeja · F ajuste · Ancho de W · 0 100% · Esc cerrar",
  "documents.diagram.hintStandalone":
    "Desplazar el zoom · Arrastrar a la bandeja · F ajuste · Ancho de W · 0 100%",
  "documents.diagram.light": "Fondo de luz",
  "documents.diagram.dark": "Fondo oscuro",
  "documents.image.expand": "Ampliar imagen",
  "documents.image.title": "Imagen",
  "documents.image.hintInline":
    "Ctrl+Scroll zoom · Arrastrar a la bandeja · Zooms de doble clic",
  "documents.image.hintInteractive":
    "Desplazar el zoom · Arrastrar a la bandeja · F ajuste · Ancho de W · 0 100%",
  "documents.pdf.fitPage": "Ajustar a la página",
  "documents.breadcrumbs": "Ruta de archivo",
  "documents.reveal": "{name} en el árbol",
  "documents.loading": "Cargando el documento…",
  "documents.retry": "Inténtalo de nuevo",
  "documents.pdf.title": "Documento PDF",
  "documents.pdf.previous": "Página anterior",
  "documents.pdf.next": "Siguiente página",
  "documents.pdf.page": "Página",
  "documents.pdf.count": "de {count}",
  "documents.pdf.zoom": "Zoom",
  "documents.pdf.out": "Alejar",
  "documents.pdf.in": "Ampliar",
  "documents.pdf.fit": "Ajustar al ancho",
  "documents.pdf.copy": "Copiar texto del documento",
  "documents.pdf.copied": "Texto copiado",
  "documents.pdf.copyError":
    "No se pudo copiar texto. Seleccione texto en la página y utilice el comando Copiar.",
  "documents.pdf.extracting": "Extracción de texto…",
  "documents.pdf.empty":
    "Este PDF no contiene ningún texto seleccionable. Puede ser un escaneo; OCR no está disponible.",
  "documents.pdf.error":
    "No se pudo abrir este PDF. Vuelve a intentarlo o elige otro archivo.",
  "documents.pdf.invalid":
    "PDF no válido o incompleto. Revisa el archivo o elige otro PDF.",
  "documents.pdf.password":
    "Este PDF requiere una contraseña. Abre una copia sin protección para verlo aquí.",
  "documents.pdf.large": "Este PDF supera el límite de 20 MB de vista previa.",
  "documents.pdf.textLimit":
    "El texto del documento excede el límite de extracción. Copie una selección o utilice un documento más pequeño.",
  "documents.open": "Abrir otro archivo…",
  "documents.read.changed": "El documento cambió mientras lo leía. Inténtelo de nuevo.",
  "documents.read.invalid":
    "No se pudo leer el texto de este documento. Compruebe el archivo y su formato.",
  "documents.read.large": "El documento supera el límite de lectura de 20 MB.",
  "documents.read.header": "Documento {name}\nRuta: {path}\n\n{text}",
  "documents.read.fallback":
    "{name} se adjunta como un archivo, sin extracción de texto. {reason}",
  "documents.html.title": "Vista previa de HTML aislado",
  "documents.html.notice":
    "Vista previa estática: se bloquean los scripts, los enlaces, la red y los activos locales. Estilos y datos incrustados: se muestran las imágenes.",
  "documents.html.error":
    "No se pudo compilar la vista previa. Vuelva al código para revisar el HTML.",
  "documents.draft.found":
    "Hay un borrador local del {date}. Restáuralo o descártalo para continuar.",
  "documents.draft.changed":
    "El archivo en el disco ha cambiado desde este borrador. Recuperación conserva ambas versiones; guardar requiere resolver el conflicto.",
  "documents.draft.restore": "Restaurar borrador",
  "documents.draft.discard": "Descartar borrador",
  "documents.draft.storage":
    "No se pudo almacenar el borrador local. Mantenga esta pestaña abierta y guarde el archivo para conservar los cambios.",
  "documents.draft.missing":
    "El archivo original no está disponible. El texto se conserva; guarde una copia en otra ruta.",
  "documents.draft.saveAs": "Guardar como…",
  "documents.draft.savedAs": "Copia guardada en {path}.",
  "documents.draft.pending": "Restaura o descarta el borrador antes de guardar.",
  "documents.saveAs.title": "Guardar una copia",
  "documents.saveAs.name": "Nombre del archivo",
  "documents.saveAs.help":
    "Elija el nombre del archivo. A continuación, seleccione una carpeta en el cuadro de diálogo del sistema. Los archivos existentes no serán reemplazados.",
  "documents.saveAs.folder": "Elija la carpeta…",
  "documents.saveAs.cancel": "Cancelar",
  "documents.saveAs.invalid":
    "Introduzca un nombre de hasta 255 bytes, sin barras ni caracteres de control. El nombre no puede ser . o ..",
};
export const fr: Record<keyof typeof pt, string> = {
  "documents.history.title": "Historique local",
  "documents.diagnostics.title": "Diagnostics",
  "documents.diagnostics.invalid": "Syntaxe non valide",
  "documents.diagnostics.incomplete": "Syntaxe incomplète",
  "documents.diagnostics.empty": "Pas de diagnostic",
  "documents.code": "Code",
  "documents.preview": "Aperçu",
  "documents.table.title": "Tableau",
  "documents.table.expand": "Agrandir le tableau",
  "documents.table.filter": "Filtrer les lignes",
  "documents.table.empty": "Aucune ligne correspondante",
  "documents.table.size": "Rangées: {rows} · Colonnes : {columns}",
  "documents.split": "Scinder",
  "documents.diagram.title": "Schéma de Mermaid",
  "documents.diagram.source": "Source du diagramme",
  "documents.diagram.error": "Vérifiez la syntaxe du diagramme de Mermaid.",
  "documents.diagram.expand": "Agrandir le diagramme",
  "documents.diagram.fit": "Adapter à la vue",
  "documents.diagram.fitWidth": "Adapter à la largeur",
  "documents.diagram.reset": "Réinitialiser le zoom",
  "documents.diagram.zoomIn": "Zoom avant",
  "documents.diagram.zoomOut": "Zoom arrière",
  "documents.diagram.zoomPreset": "Choisissez le niveau de zoom",
  "documents.diagram.visual": "Afficher le diagramme",
  "documents.diagram.code": "Afficher la source",
  "documents.diagram.copy": "Copier la source",
  "documents.diagram.copied": "Copié",
  "documents.diagram.export": "Exporter le diagramme",
  "documents.diagram.downloadSvg": "Télécharger SVG",
  "documents.diagram.downloadPng": "Télécharger PNG (haute résolution)",
  "documents.diagram.copySvg": "Copier SVG",
  "documents.diagram.hintInline":
    "Zoom Ctrl+Scroll · Faites glisser vers le pan · Double-cliquez sur les zooms",
  "documents.diagram.hintInteractive":
    "Zoom de défilement · Faites glisser vers le pan · F fit · Largeur W · 0 100% · Esc fermer",
  "documents.diagram.hintStandalone":
    "Zoom de défilement · Faites glisser vers le pan · F fit · Largeur W · 0 100%",
  "documents.diagram.light": "Fond clair",
  "documents.diagram.dark": "Fond sombre",
  "documents.image.expand": "Développez l'image",
  "documents.image.title": "Image",
  "documents.image.hintInline":
    "Zoom Ctrl+Scroll · Faites glisser vers le pan · Double-cliquez sur les zooms",
  "documents.image.hintInteractive":
    "Zoom de défilement · Faites glisser vers le pan · F fit · Largeur W · 0 100%",
  "documents.pdf.fitPage": "Adapter à la page",
  "documents.breadcrumbs": "Chemin du fichier",
  "documents.reveal": "Révéler {name} dans l'arbre",
  "documents.loading": "Chargement du document…",
  "documents.retry": "Réessayez",
  "documents.pdf.title": "Document PDF",
  "documents.pdf.previous": "Page précédente",
  "documents.pdf.next": "Page suivante",
  "documents.pdf.page": "Page",
  "documents.pdf.count": "de {count}",
  "documents.pdf.zoom": "Zoom",
  "documents.pdf.out": "Zoom arrière",
  "documents.pdf.in": "Zoom avant",
  "documents.pdf.fit": "Adapter à la largeur",
  "documents.pdf.copy": "Copier le texte du document",
  "documents.pdf.copied": "Texte copié",
  "documents.pdf.copyError":
    "Impossible de copier du texte. Sélectionnez du texte sur la page et utilisez la commande Copier.",
  "documents.pdf.extracting": "Extraire du texte…",
  "documents.pdf.empty":
    "Ce PDF ne contient aucun texte sélectionnable. Il peut s'agir d'un scan ; OCR n'est pas disponible.",
  "documents.pdf.error":
    "Impossible d’ouvrir ce PDF. Réessayez ou sélectionnez un autre fichier.",
  "documents.pdf.invalid":
    "PDF non valide ou incomplet. Vérifiez le fichier ou choisissez un autre PDF.",
  "documents.pdf.password":
    "Ce PDF nécessite un mot de passe. Ouvrez une copie non protégée pour l’afficher ici.",
  "documents.pdf.large": "Ce PDF dépasse la limite de 20 Mo.",
  "documents.pdf.textLimit":
    "Le texte du document dépasse la limite d'extraction. Copiez une sélection ou utilisez un document plus petit.",
  "documents.open": "Ouvrir un autre fichier…",
  "documents.read.changed": "Le document a changé en le lisant. Réessayez.",
  "documents.read.invalid":
    "Impossible de lire le texte de ce document. Vérifiez le fichier et son format.",
  "documents.read.large": "Le document dépasse la limite de lecture de 20 Mo.",
  "documents.read.header": "Document {name}\nChemin : {path}\n\n{text}",
  "documents.read.fallback":
    "{name} était attaché comme un fichier, sans extraction de texte. {reason}",
  "documents.html.title": "Prévisualisation HTML isolée",
  "documents.html.notice":
    "Aperçu statique : les scripts, les liens, les ressources réseau et locales sont bloqués. Styles et données intégrés : les images sont affichées.",
  "documents.html.error":
    "Impossible de créer l'aperçu. Retournez au code pour consulter le code HTML.",
  "documents.draft.found":
    "Un brouillon local datant du {date} est disponible. Restaurez-le ou supprimez-le pour continuer.",
  "documents.draft.changed":
    "Le fichier sur le disque a changé depuis ce brouillon. La récupération conserve les deux versions ; la sauvegarde nécessite la résolution du conflit.",
  "documents.draft.restore": "Restaurer le brouillon",
  "documents.draft.discard": "Supprimer le brouillon",
  "documents.draft.storage":
    "Impossible de stocker le brouillon local. Gardez cet onglet ouvert et enregistrez le fichier pour préserver vos modifications.",
  "documents.draft.missing":
    "Le fichier d'origine n'est pas disponible. Votre texte est conservé ; enregistrez une copie sur un autre chemin.",
  "documents.draft.saveAs": "Enregistrer sous…",
  "documents.draft.savedAs": "Copie sauvegardée à {path}.",
  "documents.draft.pending": "Restaurez ou supprimez le brouillon avant d’enregistrer.",
  "documents.saveAs.title": "Enregistrer une copie",
  "documents.saveAs.name": "Nom du fichier",
  "documents.saveAs.help":
    "Choisissez le nom du fichier. Ensuite, sélectionnez un dossier dans la boîte de dialogue du système. Les fichiers existants ne seront pas remplacés.",
  "documents.saveAs.folder": "Choisissez le dossier…",
  "documents.saveAs.cancel": "Annuler",
  "documents.saveAs.invalid":
    "Entrez un nom de 255 octets maximum, sans barres obliques ni caractères de contrôle. Le nom ne peut pas être . ou ..",
};
const documentMessagesByLocale = { pt, en, es, fr };
export const documentT =
  (locale: Locale) => (key: keyof typeof pt, interpolations?: Vars) =>
    fill(documentMessagesByLocale[locale][key], interpolations);
