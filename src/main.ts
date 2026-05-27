import './styles.css';
import { ViewerApp } from './engine/ViewerApp';

const canvas = document.querySelector<HTMLCanvasElement>('#viewport');

if (!canvas) {
  throw new Error('Viewport canvas is missing from index.html.');
}

const app = new ViewerApp(canvas);
app.start().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  app.showFatalError(message);
});
