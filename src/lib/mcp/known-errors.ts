import { CatalogError } from '@/domain/catalog-data';
import { ComboError } from '@/domain/combos';
import { PipelineError } from '@/domain/pipeline';
import { ResearchError } from '@/domain/research';
import { StockError } from '@/domain/stock';
import { TaskError } from '@/domain/tasks';
import { TechnicalSheetError } from '@/domain/technical-sheet';
import { TitleError } from '@/domain/title-work';
import { OptionError } from '@/lib/product-options';
import { McpToolError } from './tool';

// Los errores de la app que se le muestran a Claude tal cual, porque dicen qué corregir: un
// tipo que no está en la lista, una opción que el campo del canal no tiene. Se reconocen por
// su clase, no por su nombre: al publicar la app los nombres de las clases cambian.

/** El mensaje para mostrar, o null si es un error inesperado. */
export function appErrorMessage(e: unknown): string | null {
  if (e instanceof McpToolError) return e.message;
  if (
    e instanceof PipelineError ||
    e instanceof TitleError ||
    e instanceof ResearchError ||
    e instanceof CatalogError ||
    e instanceof ComboError ||
    e instanceof TechnicalSheetError ||
    e instanceof TaskError ||
    e instanceof StockError ||
    e instanceof OptionError
  ) {
    // Los avisos de la app hablan de la pantalla: para Claude, volver a consultar.
    return e.message.replace(/Recargá la página\./g, 'Volvé a consultarla antes de seguir.');
  }
  return null;
}
