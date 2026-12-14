---
name: Paginación de PDFKit
description: Evita páginas en blanco causadas por texto de pie fuera del área imprimible.
---

Al agregar pies de página con PDFKit, mantén su texto dentro del área limitada por los márgenes de la página. Un `text()` colocado más abajo puede activar una nueva página automáticamente, incluso si la línea decorativa parece quedar dentro de la hoja.

**Why:** La paginación automática puede producir páginas vacías adicionales sin que falle la generación del PDF.

**How to apply:** Al cambiar la composición de PDFKit, reserva espacio para el pie dentro del margen inferior y valida el número real de páginas con un PDF renderizado, no solo con el contador interno de páginas.
