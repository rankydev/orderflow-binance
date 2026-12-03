// Einstieg der Berichtsseite des Setup-Labors (lab.html, LAB-3) – eigenes Bundle (vite.lab.config.ts), lädt nichts
// von der Chart-Seite und die Chart-Seite nichts von hier.
import { mount } from 'svelte';
import LabApp from './LabApp.svelte';

mount(LabApp, { target: document.getElementById('lab')! });
