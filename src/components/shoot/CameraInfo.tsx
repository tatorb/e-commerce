'use client';

import { Info } from 'lucide-react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';

/** Cómo poner la cámara del celular en la mayor calidad, detrás de un ícono chico. */
export function CameraInfo() {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button type="button" title="La cámara en la mayor calidad" aria-label="Antes de empezar: la cámara en la mayor calidad" className="inline-flex h-7 w-7 items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground">
          <Info className="h-4 w-4" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-80 space-y-2 text-sm sm:w-96">
        <p className="font-semibold">Antes de empezar: la cámara en la mayor calidad</p>
        <p>La app sube cada foto y cada video tal como sale de la cámara, sin achicarlo. La calidad la pone el celular.</p>
        <ul className="list-disc space-y-1 pl-5">
          <li>
            <strong>iPhone:</strong> Ajustes, Cámara, Grabar video, y elegí 4K a 30 cps. En Formatos, Más compatible guarda las fotos en JPG.
          </li>
          <li>
            <strong>Android:</strong> en la cámara, tocá el engranaje y elegí la resolución más alta para fotos y 4K o UHD para videos.
          </li>
          <li>Con wifi sube mucho más rápido. Un video 4K de un minuto pesa unos 400 MB.</li>
        </ul>
        <p className="text-muted-foreground">Si algo sale por debajo de HD, la app no lo deja subir y te avisa.</p>
      </PopoverContent>
    </Popover>
  );
}
