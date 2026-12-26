import type { ComponentName } from "@eevee/genui";
import type { ComponentType } from "react";
import { Chart } from "./chart.tsx";
import {
  Alert,
  Badge,
  Code,
  Link,
  List,
  ListItem,
  Progress,
  Stat,
  Text,
  Ticket,
} from "./content.tsx";
import { Button, Checkbox, Input, NumberInput, Select, Slider } from "./controls.tsx";
import { Figure, Image } from "./image.tsx";
import { Card, Column, Details, Grid, Row } from "./layout.tsx";
import { Mock, MockBox, MockCol, MockOverlay, MockRow } from "./mock.tsx";
import type { GenuiProps } from "./props.ts";
import { Table } from "./table.tsx";
import { Tabs, TabsPanel } from "./tabs.tsx";
import { Timeline } from "./timeline.tsx";

export const REGISTRY = {
  Card,
  Row,
  Column,
  Grid,
  Tabs,
  "Tabs.Panel": TabsPanel,
  Details,
  Text,
  Code,
  Link,
  List,
  "List.Item": ListItem,
  Table,
  Badge,
  Alert,
  Stat,
  Progress,
  Button,
  Select,
  Slider,
  Number: NumberInput,
  Checkbox,
  Input,
  Image,
  Figure,
  Chart,
  Timeline,
  Mock,
  "Mock.Row": MockRow,
  "Mock.Col": MockCol,
  "Mock.Box": MockBox,
  "Mock.Overlay": MockOverlay,
  Ticket,
} satisfies { readonly [Name in ComponentName]: ComponentType<GenuiProps<Name>> };
